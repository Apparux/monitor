import assert from "node:assert/strict"
import { test } from "node:test"
import { chromium } from "playwright"
import { createServer } from "vite"

const entry = `
import { createRoot } from "react-dom/client"
import { TooltipProvider } from "./components/ui/tooltip"
import { NodeRouteDialog } from "./pages/NodeRouteDialog"
import { NodeForm, TagsDialog } from "./pages/NodeDialogs"
import { SettingsTab } from "./pages/Settings"
import { Update } from "./pages/Update"
import { Toaster } from "sonner"
import "./index.css"
const root = createRoot(document.getElementById("root"))
const node = { id: 1, name: "测试节点", online: true, route: null, tags: ["已有"], traffic_reset_day: 1,
  traffic_base: 1000, billing_cycle: "1m", price: 0, currency: "USD", group: "", country: "CN" }
const props = { node, nodes: [node], onClose: () => root.render(null), onRetested() {}, onSaved() {} }
const versions = { hub: "1.7.0", hub_latest: "1.7.1", agent_latest: "1.4.1", notice: true }
const pages = { route: NodeRouteDialog, edit: NodeForm, tags: TagsDialog, settings: SettingsTab,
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
  assert.deepEqual(writes.pop().tags, ["已有", "福建"])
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
  assert.deepEqual(errors, [])
})
