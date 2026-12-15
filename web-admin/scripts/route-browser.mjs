import assert from "node:assert/strict"
import { test } from "node:test"
import { chromium } from "playwright"
import { createServer } from "vite"

const entry = `
import { createRoot } from "react-dom/client"
import { TooltipProvider } from "./components/ui/tooltip"
import { NodeRouteDialog } from "./pages/NodeRouteDialog"
import { BandwidthDialog, NodeForm, TagsDialog } from "./pages/NodeDialogs"
import { Nodes } from "./pages/Nodes"
import { SettingsTab } from "./pages/Settings"
import { Update } from "./pages/Update"
import { Toaster } from "sonner"
import "./index.css"
const root = createRoot(document.getElementById("root"))
const node = { id: 1, name: "测试节点", public: true, online: true, last_seen_ago: 0, route: null, tags: ["已有"],
  bandwidth: "", traffic_reset_day: 1, traffic_base: 1000, traffic_limit: 0, month_used: 0, billing_cycle: "1m",
  price: 0, currency: "USD", expires_at: null, expires_in: null, group: "", country: "CN", addresses: [] }
const nodeWithBw = { ...node, id: 2, name: "带宽节点", bandwidth: "500Mbps" }
const routeNodes = [
  {
    ...node,
    id: 10,
    name: "Premium_CN2",
    bandwidth: "500Mbps",
    route: {
      tested_at: 1765359000,
      region: "福建",
      pending: false,
      can_retest: true,
      v4: {
        ct: { route: "CN2 GIA", inferred: true },
        cu: { route: "9929", inferred: false },
        cm: { route: "CMIN2", inferred: true },
      },
      v6: null,
    },
  },
  {
    ...node,
    id: 11,
    name: "TencentCloud_Edu",
    bandwidth: "1Gbps",
    route: {
      tested_at: 1765359000,
      region: "福建",
      pending: false,
      can_retest: true,
      v4: {
        ct: { route: "unknown", inferred: false },
        cu: { route: "4837", inferred: true },
        cm: { route: "CMI", inferred: true },
      },
      v6: null,
    },
  },
  {
    ...node,
    id: 12,
    name: "AliYun_99",
    route: {
      tested_at: 1765359000,
      region: "福建",
      pending: false,
      can_retest: true,
      v4: {
        ct: { route: null, inferred: false },
        cu: { route: "4837", inferred: true },
        cm: { route: "CMI", inferred: true },
      },
      v6: null,
    },
  },
  {
    ...node,
    id: 13,
    name: "V6_Only",
    route: {
      tested_at: 1765359000,
      region: "福建",
      pending: false,
      can_retest: true,
      v4: null,
      v6: {
        ct: { route: "163", inferred: true },
        cu: { route: null, inferred: false },
        cm: { route: "unknown", inferred: false },
      },
    },
  },
  {
    ...node,
    id: 14,
    name: "NoRoute_Node",
    route: null,
  },
]
const props = { node, nodes: [node], onClose: () => root.render(null), onRetested() {}, onSaved() {} }
const versions = { hub: "1.7.0", hub_latest: "1.7.1", agent_latest: "1.4.1", notice: true }
const pages = { route: NodeRouteDialog, edit: NodeForm, tags: TagsDialog, settings: SettingsTab,
  editBw: () => <NodeForm {...props} node={nodeWithBw} nodes={[node, nodeWithBw]} />,
  bandwidth: () => <BandwidthDialog {...props} nodes={[node, nodeWithBw]} />,
  nodes: () => <Nodes nodes={routeNodes} refresh={() => {}} site="https://hub.example.com" refusal="" />,
  legacy: () => <Update versions={versions} nodes={[{ ...node, agent_version: "1.4.0" }]} site="https://hub.example.com" refusal="" /> }
window.show = name => {
  const Page = pages[name]
  root.render(<TooltipProvider><Toaster /><Page {...props} /></TooltipProvider>)
}
window.show("route")`

test("首测超时、重开、标签草稿和回程目标提交", async (t) => {
  const server = await createServer({
    server: { host: "127.0.0.1" },
    plugins: [{ name: "dialog-fixture", enforce: "pre", load: (id) => id.endsWith("/src/main.tsx") ? entry : null }],
  })
  await server.listen()
  t.after(() => server.close())
  const browser = await chromium.launch({ channel: process.env.CI ? undefined : "chrome" })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("console", (message) => {
    if (message.type() !== "error") return
    if (message.location().url.endsWith("/api/settings") && /^Failed to load resource: .*\b500\b/.test(message.text())) return
    errors.push(message.text())
  })
  await page.route("**/favicon.svg*", (route) => route.fulfill({ status: 204 }))
  await page.clock.install()
  let pending = false
  let reads = 0
  const writes = []
  let holdWrite
  let readStatus = 200
  let customRouteDetail = null
  let settings = { route_public_retest: false, route_target_overrides: null, timezones: [] }
  await page.route("**/api/**", (route) => {
    const request = route.request()
    if (request.method() === "POST") {
      pending = true
      return route.fulfill({ status: 202, json: { pending, request_id: "manual" } })
    }
    if (request.method() === "PUT") {
      writes.push(request.postDataJSON())
      if (holdWrite) return holdWrite.resolve(route)
      return route.fulfill({ json: { ok: true } })
    }
    if (request.url().endsWith("/route")) {
      reads++
      if (customRouteDetail) return route.fulfill({ json: customRouteDetail })
      return route.fulfill({ json: { tested_at: null, results: [], pending, pending_request_id: pending ? "manual" : null } })
    }
    return route.fulfill({ status: readStatus, json: settings })
  })
  await page.goto(server.resolvedUrls.local[0])
  const show = (name) => page.evaluate((value) => window.show(value), name)
  const button = (name) => page.getByRole("button", { name, exact: true })
  await button("重测").click()
  await button("检测中…").waitFor()
  await page.keyboard.press("Escape")
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  await show("route")
  await button("检测中…").waitFor()
  for (let i = 0; i < 20; i++) {
    const read = page.waitForResponse((response) => response.url().endsWith("/route"))
    if (i === 19) pending = false
    await page.clock.fastForward(3050)
    await (await read).finished()
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())))
  }
  assert.ok(reads >= 22)
  await page.getByText(/检测中断或超时/).waitFor()
  assert.ok(await button("重测").isEnabled())
  await show("tags")
  await page.getByText("测试节点", { exact: true }).click()
  const draft = page.getByPlaceholder(/输入标签/)
  await draft.fill("长".repeat(17))
  await page.locator('button[type="submit"]').click()
  assert.equal(writes.length, 0)
  await draft.fill("双栈")
  await draft.dispatchEvent("keydown", { key: "Enter", isComposing: true })
  assert.equal(await draft.inputValue(), "双栈")
  await page.getByRole("button", { name: /应用 1 个标签/ }).click()
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  assert.deepEqual(writes.pop(), { ids: [1], patch: { tags: ["双栈"] } })
  await show("edit")
  await draft.fill("福建")
  await button("保存").click()
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  const tagWrite = writes.pop()
  assert.deepEqual(tagWrite.tags, ["已有", "福建"])
  assert.equal("bandwidth" in tagWrite, false)

  // Single-node bandwidth edit: pre-filled, trimmed on save, and cleared to "".
  await show("edit")
  const bwInput = page.getByPlaceholder("如 500Mbps、1Gbps")
  assert.equal(await bwInput.inputValue(), "")
  await bwInput.fill(" 500Mbps ")
  await button("保存").click()
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  assert.equal(writes.pop().bandwidth, "500Mbps")

  await show("editBw")
  assert.equal(await bwInput.inputValue(), "500Mbps")
  await bwInput.fill("   ")
  await button("保存").click()
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  assert.equal(writes.pop().bandwidth, "")

  // Batch bandwidth dialog: set and clear.
  await show("bandwidth")
  await page.getByText("测试节点", { exact: true }).click()
  await bwInput.fill(" 200Mbps ")
  await page.getByRole("button", { name: /设为「200Mbps」/ }).click()
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  assert.deepEqual(writes.pop(), { ids: [1], patch: { bandwidth: "200Mbps" } })

  await show("bandwidth")
  await page.getByText("带宽节点", { exact: true }).click()
  await page.getByRole("button", { name: /清空带宽/ }).click()
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  assert.deepEqual(writes.pop(), { ids: [2], patch: { bandwidth: "" } })
  await show("settings")
  await button("保存回程设置").click()
  await button("保存回程设置").waitFor()
  assert.deepEqual(writes.pop(), { route_public_retest: false })
  await button("JSON 原文").click()
  const editor = page.locator("textarea").last()
  await editor.fill("[]")
  assert.ok(await button("保存回程设置").isDisabled())
  const config = { region: "福建", interval_secs: 12, targets: [{ carrier: "ct", family: "v4", host: "ct.example.org" }] }
  await editor.fill(JSON.stringify(config))
  await button("表单编辑").click()
  assert.equal(await page.getByPlaceholder("43200").inputValue(), "12")
  const saved = page.waitForResponse((response) => response.url().endsWith("/settings") && response.request().method() === "GET")
  await button("保存回程设置").click()
  await saved
  assert.deepEqual(writes.pop(), { route_targets: config, route_public_retest: false })
  await button("JSON 原文").click()
  await editor.fill(JSON.stringify(config))
  await button("清空并恢复默认目标").click()
  await button("保存回程设置").click()
  await button("保存回程设置").waitFor()
  assert.deepEqual(writes.pop(), { route_targets: null, route_public_retest: false })
  await button("表单编辑").click()
  const region = page.getByPlaceholder("福建", { exact: true })
  readStatus = 500
  await region.fill("已提交")
  await button("保存回程设置").click()
  await page.getByText(/未能刷新设置/).first().waitFor()
  assert.equal(await region.inputValue(), "已提交")
  assert.equal(writes.pop().route_targets.region, "已提交")

  readStatus = 200
  holdWrite = Promise.withResolvers()
  await region.fill("提交中")
  await button("保存回程设置").click()
  const slowWrite = await holdWrite.promise
  assert.equal(writes.pop().route_targets.region, "提交中")
  await region.fill("新草稿")
  const permission = page.getByRole("switch").last()
  await permission.click()
  settings.route_target_overrides = { region: "提交中" }
  await slowWrite.fulfill({ json: { ok: true } })
  await button("保存回程设置").waitFor()
  assert.equal(await region.inputValue(), "新草稿")
  assert.equal(await permission.getAttribute("aria-checked"), "true")

  holdWrite = undefined
  settings = { route_targets: { ...config, region: "旧接口回读" }, route_public_retest: true, timezones: [] }
  await button("保存回程设置").click()
  await button("保存回程设置").waitFor()
  assert.deepEqual(writes.pop(), { route_targets: { region: "新草稿" }, route_public_retest: true })
  assert.equal(await region.inputValue(), "旧接口回读")
  assert.equal(await page.getByPlaceholder("43200").inputValue(), "12")
  await show("legacy")
  await page.getByText("1 台待升级", { exact: true }).waitFor()
  await page.getByText("待升级的节点", { exact: true }).click()
  await page.getByText("测试节点", { exact: true }).waitFor()
  assert.equal(await page.getByRole("link", { name: "发布说明" }).count(), 0)

  // Nodes table route badges: no `*` suffix, `unknown` -> `—`, 3-carrier slot alignment on partial failure.
  customRouteDetail = {
    tested_at: 1765359000,
    region: "福建",
    pending: false,
    can_retest: true,
    results: [
      { carrier: "ct", family: "v4", route: "CN2 GIA", inferred: true, hops: ["59.43.1.1"], error: null },
      { carrier: "cu", family: "v4", route: "unknown", inferred: false, hops: ["10.0.0.1"], error: null },
      { carrier: "cm", family: "v4", route: null, inferred: false, hops: [], error: "timeout" },
    ],
  }
  await show("nodes")
  await page.locator('tbody tr[data-id="10"]').waitFor()
  const headers = await page.locator("thead th").allTextContents()
  assert.ok(headers.includes("带宽"), `expected 带宽 column in headers: ${headers}`)
  assert.equal(await page.locator('tbody tr[data-id="10"] td').nth(4).textContent(), "500Mbps")
  assert.equal(await page.locator('tbody tr[data-id="11"] td').nth(4).textContent(), "1Gbps")
  assert.equal(await page.locator('tbody tr[data-id="12"] td').nth(4).textContent(), "—")
  const rowPills = async (id) => {
    const spans = page.locator(`tbody tr[data-id="${id}"] button[aria-label="查看完整回程线路与跳点"] > span`)
    return {
      texts: await spans.allTextContents(),
      titles: await spans.evaluateAll((els) => els.map((el) => el.getAttribute("title"))),
    }
  }
  const premium = await rowPills(10)
  assert.deepEqual(premium.texts, ["电 CN2 GIA", "联 9929", "移 CMIN2"])
  assert.deepEqual(premium.titles, [
    "电信 V4 回程：CN2 GIA（依据骨干特征推断）",
    "联通 V4 回程：9929",
    "移动 V4 回程：CMIN2（依据骨干特征推断）",
  ])
  const tencent = await rowPills(11)
  assert.deepEqual(tencent.texts, ["电 —", "联 4837", "移 CMI"])
  assert.deepEqual(tencent.titles, [
    "电信 V4 回程：已到达目标，未识别骨干线路",
    "联通 V4 回程：4837（依据骨干特征推断）",
    "移动 V4 回程：CMI（依据骨干特征推断）",
  ])
  const aliyun = await rowPills(12)
  assert.deepEqual(aliyun.texts, ["电 —", "联 4837", "移 CMI"])
  assert.deepEqual(aliyun.titles, [
    "电信 V4 暂无回程结果",
    "联通 V4 回程：4837（依据骨干特征推断）",
    "移动 V4 回程：CMI（依据骨干特征推断）",
  ])
  const v6only = await rowPills(13)
  assert.deepEqual(v6only.texts, ["电 163", "联 —", "移 —"])
  assert.deepEqual(v6only.titles, [
    "电信 V6 回程：163（依据骨干特征推断）",
    "联通 V6 暂无回程结果",
    "移动 V6 回程：已到达目标，未识别骨干线路",
  ])
  assert.equal(await page.locator('tbody tr[data-id="14"] button[aria-label="查看完整回程线路与跳点"]').count(), 0)
  const tableText = await page.locator("tbody").innerText()
  assert.ok(!tableText.includes("*"), `unexpected asterisk in nodes table: ${tableText}`)
  assert.ok(!tableText.toLowerCase().includes("unknown"), `unexpected unknown in nodes table: ${tableText}`)

  // Clicking a node's route pills opens NodeRouteDialog with unified badge/tooltip rendering.
  await page.locator('tbody tr[data-id="12"] button[aria-label="查看完整回程线路与跳点"]').click()
  const dialog = page.getByRole("dialog")
  await dialog.getByText("CN2 GIA", { exact: true }).waitFor()
  const dialogText = await dialog.innerText()
  assert.ok(!dialogText.includes("*"), `unexpected asterisk in route dialog: ${dialogText}`)
  assert.ok(!dialogText.toLowerCase().includes("unknown"), `unexpected unknown in route dialog: ${dialogText}`)
  assert.equal(
    await dialog.locator('[title="电信 V4 回程：CN2 GIA（依据骨干特征推断）"]').textContent(),
    "CN2 GIA",
  )
  assert.equal(
    await dialog.locator('[title="联通 V4 回程：已到达目标，未识别骨干线路"]').textContent(),
    "—",
  )
  await dialog.getByText("已到达目标，未识别骨干线路", { exact: true }).waitFor()
  assert.equal(
    await dialog.locator('[title="移动 V4 回程检测失败：timeout"]').textContent(),
    "—",
  )
  await dialog.getByText("错误：timeout", { exact: true }).waitFor()
  assert.equal(
    await dialog.locator('[title="电信 V6 暂无回程结果"]').textContent(),
    "—",
  )
  assert.deepEqual(errors, [])
})
