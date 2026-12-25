import { memo, useEffect, useLayoutEffect, useRef, useState } from "react"
import { ArrowDownAZ, Copy, Cpu, Download, Gauge, Layers, Pencil, Plus, Route, Server, Tag, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

import { Command, ConfirmDialog, copy, Segments } from "@/components/common"
import { DragHandle, useDragOrder } from "@/components/drag"
import { GroupFilter, nameText, NodeSearch, searchNodes, useGroupFilter } from "@/components/pickers"
import {
  api,
  byName,
  CARRIER_SHORT_LABELS,
  formatRouteLabel,
  formatRouteTooltip,
  groupsOf,
  hasRouteFamilyEntries,
  inGroup,
  keepOrder,
  ROUTE_CARRIERS,
  routeBadgeClass,
  shortAddress,
  UNKNOWN_ROUTE_BADGE_TEXT,
  type Node,
  type NodeRouteSummary,
  type RouteFamily,
  type Source,
} from "@/lib/api"
import { uninstallCommand } from "@/lib/commands"
import { bytes, FOREVER, money, uptime } from "@/lib/format"
import { useSettings } from "@/lib/settings"
import { InstallDialog, RegisterDialog, useRegisterWindow } from "@/pages/Install"
import { BandwidthDialog, CreateNode, GroupDialog, HardwareDialog, NodeForm, TagsDialog } from "@/pages/NodeDialogs"
import { NodeRouteDialog } from "@/pages/NodeRouteDialog"

const SOURCES: Record<Source, string> = {
  manual: "手动填写",
  interface: "网卡地址",
  exit: "hub 看到的出口，不在节点网卡上（NAT 或代理）",
  connection: "hub 看到的连接地址",
}

// The address a node is reached by, one per family, each click-to-copy: pasting
// one into an ssh command is why they are shown. Where each came from is in the
// tooltip, keeping the column to addresses alone.
//
// Drawn again only when the addresses change, not with the rest of its row:
// redrawing a tooltip per address on every push would raise the panel's script
// time at a hundred nodes from 66 to 128 ms a second.
const Addresses = memo(
  function Addresses({ list }: { list: NonNullable<Node["addresses"]> }) {
    if (!list.length) return <span className="text-sm text-muted-foreground">—</span>
    return (
      // As wide as the longer address, so both tooltips open from one right
      // edge and the one for a short IPv4 does not cover the IPv6 below it.
      <div className="grid w-fit gap-y-0.5">
        {list.map(({ address, source }) => (
          // Beside the addresses rather than under one, where it would cover
          // the other; and gone once the pointer leaves it.
          <Tooltip key={address} disableHoverableContent>
            <TooltipTrigger asChild>
              <button
                type="button"
                // The toast names what was copied: a tap shows no tooltip, and
                // the cell may show the address shortened.
                onClick={() => copy(address, `已复制 ${address}`)}
                aria-label={`复制 ${address}`}
                className="tnum group inline-flex items-center gap-1 text-sm hover:text-foreground"
              >
                {shortAddress(address)}
                <Copy className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right" sideOffset={6} className="max-w-xs">
              <div className="tnum">{address}</div>
              <div className="opacity-70">{SOURCES[source]}，点击复制</div>
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
    )
  },
  // Rows arrive as fresh objects on every push, so the list is compared by value.
  (a, b) => JSON.stringify(a.list) === JSON.stringify(b.list),
)

// Quick filters over the node list, each gathering the rows already marked for
// it: the traffic tint, and the window the expiry reminder covers plus any date
// already past, which needs renewing all the more.
const ATTENTION: [key: string, label: string, test: (n: Node, warnAt: number, expiryDays: number) => boolean][] = [
  ["offline", "离线", (n) => !n.online],
  ["traffic", "流量预警", (n, warnAt) => trafficTone(n, warnAt) !== ""],
  ["expiring", "即将到期", (n, _, days) => n.expires_in !== null && n.expires_in <= days],
  ["private", "不公开", (n) => !n.public],
]

// Traffic turns a subdued orange at the alert threshold and a subdued red once
// the allowance is used up, so the table agrees with the alerts. With alerts
// off, the threshold's default of 80 % still marks a node running short.
function trafficTone(n: Node, warnAt: number) {
  if (n.traffic_limit <= 0) return ""
  if (n.month_used >= n.traffic_limit) return "text-over"
  return n.month_used * 100 >= n.traffic_limit * warnAt ? "text-near" : ""
}

type RowAction = "install" | "edit" | "delete" | "route"
type RowEvents = {
  handle: (id: number) => Pick<React.ComponentProps<"button">, "onPointerDown" | "onKeyDown">
  open: (action: RowAction, id: number) => void
}
type RowProps = {
  id: number
  name: string
  country: string
  countryPin: boolean
  group: string
  tags: string[]
  route: NodeRouteSummary | null
  addresses: NonNullable<Node["addresses"]>
  online: boolean
  isPublic: boolean
  /** How long an offline node has been silent, or "" where nothing is shown. */
  silentFor: string
  used: string
  tone: string
  limit: string
  bandwidth: string
  price: string
  expires: string
  rowClass: string
  dragged: true | undefined
  searching: boolean
  refused: boolean
  events: RowEvents
}

// One node's row, drawn from what it shows rather than from the node: every push
// replaces every node, while the figures a row shows rarely change between two.
// Redrawing all of them would cost the page 84 ms per push against 25 at 200
// nodes in desktop Chromium, 379 against 77 with its CPU slowed fourfold. The
// handlers in `events` are created once and read the list's state when they
// run, so a row left as it was holds no stale ones.
const NodeRow = memo(
  function NodeRow(p: RowProps) {
    const activeRouteFamily: RouteFamily | null = hasRouteFamilyEntries(p.route?.v4)
      ? "v4"
      : hasRouteFamilyEntries(p.route?.v6)
        ? "v6"
        : null
    const routeFamilyMap = activeRouteFamily ? p.route?.[activeRouteFamily] : null
    return (
      <TableRow data-id={p.id} data-dragging={p.dragged} className={p.rowClass}>
        {/* Wraps: under the cell's default nowrap, one long name would
            widen the table until the actions left the screen. */}
        <TableCell className="whitespace-normal">
          <div className="flex items-center gap-2">
            <DragHandle
              {...p.events.handle(p.id)}
              name={p.name}
              disabled={p.searching}
              title={p.searching ? "清空搜索和筛选后可拖动排序" : undefined}
            />
            <div className="min-w-24">
              {/* Lines are balanced, so none ends on a character or two. */}
              <div className="font-medium text-balance break-keep">
                {nameText(p.name)}
                {/* In the name's flow, a fixed gap after its last word.
                    Beside the block it would sit at the cell's edge
                    whenever the name or group wraps, since a wrapped
                    block spans the whole width. The gap is a figure
                    space, which does not break: the badge moves down
                    with the last word rather than open a line alone. */}
                {p.country && "\u2007"}
                {p.country && (
                  <Badge
                    variant="outline"
                    title={p.countryPin ? "手动指定" : undefined}
                    className="align-middle font-normal text-muted-foreground"
                  >
                    {p.country}
                  </Badge>
                )}
              </div>
              {p.group && <div className="text-xs text-balance text-muted-foreground">{p.group}</div>}
              {p.tags.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {p.tags.map((tag) => (
                    <Badge key={tag} variant="secondary" className="h-4.5 px-1.5 text-[11px] font-normal">
                      {tag}
                    </Badge>
                  ))}
                </div>
              )}
              {activeRouteFamily && routeFamilyMap && (
                <button
                  type="button"
                  onClick={() => p.events.open("route", p.id)}
                  aria-label="查看完整回程线路与跳点"
                  title="查看完整回程线路与跳点"
                  className="mt-1 flex flex-wrap items-center gap-1 text-left transition-opacity hover:opacity-80"
                >
                  {ROUTE_CARRIERS.map((carrier) => {
                    const entry = routeFamilyMap[carrier]
                    const label = formatRouteLabel(entry)
                    const displayText = label ?? UNKNOWN_ROUTE_BADGE_TEXT
                    return (
                      <span
                        key={carrier}
                        title={formatRouteTooltip(entry, carrier, activeRouteFamily)}
                        className={`inline-flex items-center rounded border px-1 py-0 text-[10px] leading-4 font-medium whitespace-nowrap ${routeBadgeClass(entry?.route)}`}
                      >
                        {CARRIER_SHORT_LABELS[carrier]} {displayText}
                      </span>
                    )
                  })}
                </button>
              )}
            </div>
          </div>
        </TableCell>
        {/* Addresses live only here, never on the public page. */}
        <TableCell>
          <Addresses list={p.addresses} />
        </TableCell>
        <TableCell>
          {/* Stacked and centred on one axis. The slot is as wide as
              the three-character 不公开, so a lone pill sits where it
              would above that one and every row lines up. */}
          <div className="flex w-fit min-w-14 flex-col items-center gap-1">
            <Badge variant={p.online ? "default" : "secondary"} className="font-normal">
              {p.online ? "在线" : "离线"}
            </Badge>
            {!p.isPublic && <Badge variant="outline" className="font-normal">不公开</Badge>}
            {/* Under the badge, not inside it: the column is a tenth of
                the table and the three do not share one line. A slot of
                the pills' width that the text spills out of evenly, so a
                long duration does not widen the slot and move the
                pills off the axis the other rows share. */}
            {p.silentFor && (
              <div className="flex w-14 justify-center">
                <span className="tnum text-xs whitespace-nowrap text-muted-foreground">
                  {p.silentFor}
                </span>
              </div>
            )}
          </div>
        </TableCell>
        {/* Counted by the node's own billing rule, as on the public
            page. Two unbreakable halves, so a narrow table moves the
            limit to a second line rather than splitting a figure. */}
        <TableCell className="tnum text-sm whitespace-normal">
          <span className={`whitespace-nowrap ${p.tone}`}>
            {p.used}
          </span>{" "}
          <span className="whitespace-nowrap text-muted-foreground">
            / {p.limit}
          </span>
        </TableCell>
        <TableCell className="tnum max-w-36 truncate text-sm" title={p.bandwidth || undefined}>
          {p.bandwidth || <span className="text-muted-foreground">—</span>}
        </TableCell>
        <TableCell className="tnum text-sm">
          {p.price}
          <div className="text-xs text-muted-foreground xl:hidden">{p.expires}</div>
        </TableCell>
        <TableCell className="hidden text-sm xl:table-cell">{p.expires}</TableCell>
        <TableCell className="text-right whitespace-nowrap">
          <Button variant="ghost" size="icon" onClick={() => p.events.open("route", p.id)} title="回程线路" aria-label="回程线路">
            <Route />
          </Button>
          <Button variant="ghost" size="icon" disabled={p.refused} onClick={() => p.events.open("install", p.id)} title="安装 Agent" aria-label="安装 Agent">
            <Download />
          </Button>
          <Button variant="ghost" size="icon" onClick={() => p.events.open("edit", p.id)} title="编辑节点" aria-label="编辑节点">
            <Pencil />
          </Button>
          <Button variant="ghost" size="icon" onClick={() => p.events.open("delete", p.id)} title="删除节点" aria-label="删除节点">
            <Trash2 className="text-destructive" />
          </Button>
        </TableCell>
      </TableRow>
    )
  },
  // Every prop but the address/tags/route fields is a string, number or flag, or is created once.
  (a, b) => (Object.keys(a) as (keyof RowProps)[]).every((k) =>
    k === "addresses" || k === "tags" || k === "route"
      ? JSON.stringify(a[k]) === JSON.stringify(b[k])
      : a[k] === b[k]),
)

export function Nodes({ nodes, refresh, site, refusal }: { nodes: Node[]; refresh: () => void; site: string; refusal: string }) {
  const settings = useSettings(true).s
  const warnAt = Number(settings?.notify_traffic) || 80
  const expiryDays = Number(settings?.notify_expiry) || 7
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<Node | null>(null)
  const [routeNodeId, setRouteNodeId] = useState<number | null>(null)
  const [installing, setInstalling] = useState<Node | null>(null)
  const [registering, setRegistering] = useState(false)
  const reg = useRegisterWindow()
  const [deleting, setDeleting] = useState<Node | null>(null)
  const [removing, setRemoving] = useState(false)
  const [query, setQuery] = useState("")
  const [group, setGroup] = useGroupFilter(nodes)
  const [status, setStatus] = useState("all")
  const [grouping, setGrouping] = useState(false)
  const [tagging, setTagging] = useState(false)
  const [bandwidths, setBandwidths] = useState(false)
  const [hardware, setHardware] = useState(false)
  const [sorting, setSorting] = useState(false)
  // A row to bring into view once the list shows it: a new node, which lands
  // first while the list may be scrolled far down; or one that joined a group,
  // which the hub moved to the group's rows, once the list carries the move. A
  // filter hiding it cancels the scroll rather than leaving one to fire when it
  // is cleared.
  const reveal = useRef<{ id: number; group?: string } | null>(null)
  const drag = useDragOrder(nodes, "nodes", refresh)
  // For an undo pressed long after the render that offered it.
  const latest = useRef(drag.order)
  useEffect(() => { latest.current = drag.order })
  // Counted within the search and the group, so each count is what its filter
  // would then show.
  const found = inGroup(searchNodes(drag.order, query), group)
  const attention = ATTENTION.map(([key, label, test]) => ({ key, label, rows: found.filter((n) => test(n, warnAt, expiryDays)) }))
  const picked = attention.find((a) => a.key === status)
  const showChips = status !== "all" || ATTENTION.some(([, , test]) => nodes.some((n) => test(n, warnAt, expiryDays)))
  const chips = attention
    .filter((a) => a.key === status || a.rows.length)
    // The count dimmed only on the picked chip's white face; on the muted
    // track it takes the label's colour, which already clears 4.5:1 there.
    .map((a) => ({ key: a.key, label: <>{a.label} <span className={`tnum ml-0.5 text-xs font-normal ${a.key === status ? "text-muted-foreground" : ""}`}>{a.rows.length}</span></> }))
  const visible = picked?.rows ?? found
  useEffect(() => {
    if (!reveal.current) return
    const { id, group: joined } = reveal.current
    const node = nodes.find((n) => n.id === id)
    if (!node || (joined !== undefined && node.group !== joined)) return
    document.querySelector(`tbody tr[data-id="${id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" })
    reveal.current = null
  })
  const searching = query.trim() !== "" || group !== "all" || status !== "all"

  // The columns as the whole list lays them out, taken as a search or a filter
  // begins, while that list is still on screen. The narrowed table is laid out
  // by these shares, so the columns stay where they were rather than refit the
  // rows left. Shares rather than pixels, so it still follows the window.
  const head = useRef<HTMLTableRowElement>(null)
  const [layout, setLayout] = useState<{ width: number; shares: number[] } | null>(null)
  function narrow<T>(set: (v: T) => void) {
    return (v: T) => {
      const row = head.current
      if (!searching && row) {
        const width = row.getBoundingClientRect().width
        setLayout({ width, shares: [...row.cells].map((c) => c.getBoundingClientRect().width / width) })
      }
      set(v)
    }
  }
  const frozen = searching ? layout : null
  // A new width lays the page out afresh: the shares were taken at another, and
  // the narrowed rows are left to size the columns. A phone's address bar
  // collapsing resizes only the height.
  useEffect(() => {
    if (!frozen) return
    const width = innerWidth
    const thaw = () => innerWidth !== width && setLayout(null)
    addEventListener("resize", thaw)
    return () => removeEventListener("resize", thaw)
  }, [frozen])
  const col = (i: number) => frozen?.shares[i] ? { width: `${frozen.shares[i] * 100}%` } : undefined
  const uninstall = refusal ? "" : uninstallCommand(site)

  // Under a filter the rows on screen are not the order, so a handle cannot
  // move one. A press says why and offers the way out, which a disabled
  // button would not: it takes no press, and a touch screen shows no title.
  const locked = {
    onPointerDown: (e: React.PointerEvent) => e.button === 0 && hintLocked(),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return
      e.preventDefault()
      hintLocked()
    },
  }
  // What the rows' handlers read when they run: the drag as of this render, and
  // the node a button opens as the list now has it. Updated before paint, so a
  // press on what is on screen never reads the render before it.
  const live = useRef({ drag, searching, locked, nodes })
  useLayoutEffect(() => { live.current = { drag, searching, locked, nodes } })
  const [events] = useState<RowEvents>(() => {
    const target = (id: number) => (live.current.searching ? live.current.locked : live.current.drag.handle(id))
    const open = {
      install: setInstalling,
      edit: setEditing,
      delete: setDeleting,
      route: (n: Node) => setRouteNodeId(n.id),
    }
    return {
      handle: (id) => ({
        onPointerDown: (e) => target(id).onPointerDown(e),
        onKeyDown: (e) => target(id).onKeyDown(e),
      }),
      open: (action, id) => {
        const node = live.current.nodes.find((n) => n.id === id)
        if (node) open[action](node)
      },
    }
  })
  function hintLocked() {
    toast("筛选时不能拖动排序", {
      id: "drag-locked",
      action: { label: "清除筛选", onClick: () => { scrollTo(0, 0); setQuery(""); setGroup("all"); setStatus("all") } },
    })
  }

  function followGroup(id: number, group?: string) {
    if (group) reveal.current = { id, group }
    refresh()
  }

  // Confirmed first, since it replaces an order that may have taken many
  // drags; the toast then keeps an undo long enough to think it over.
  async function sortByName() {
    setSorting(false)
    const rows = head.current!.closest("table")!.tBodies[0]
    const before = drag.order.map((n) => n.id)
    if (!await drag.arrange(byName(drag.order).map((n) => n.id), rows)) return
    // Against the list as it is by then, which the hub requires in full: a node
    // added since keeps the place the hub gave it.
    const undo = () => drag.arrange(keepOrder(before, latest.current).map((n) => n.id), rows)
    toast.success("已按名称排序", { duration: 15_000, action: { label: "撤销", onClick: undo } })
  }

  async function remove() {
    if (!deleting) return
    setRemoving(true)
    try {
      await api(`/nodes/${deleting.id}`, { method: "DELETE" })
      toast.success("已删除")
      setDeleting(null)
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setRemoving(false)
    }
  }

  return (
    <div className="space-y-4">
      {refusal && <p className="text-sm text-muted-foreground">{refusal}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <div className={`mr-auto flex w-full gap-2 sm:w-auto ${showChips ? "xl:mr-0" : ""}`}>
          <NodeSearch className="min-w-0 flex-1 sm:w-64 sm:flex-none xl:w-48" value={query} onChange={narrow(setQuery)} />
          <GroupFilter nodes={nodes} value={group} onChange={narrow(setGroup)} className="w-32" />
        </div>
        {/* In the toolbar from xl up, so a filter appearing does not move the
            table. A filter with nothing to show is left out unless picked: the
            row then reads at a glance whether anything needs attention. Picked,
            it stays when its count drops to zero, so the list does not change
            under the reader. The slot is decided on the whole list, so searching
            or switching group does not move the toolbar or the table. */}
        {showChips && (
          <div className="order-last min-h-8 w-full xl:order-none xl:mr-auto xl:w-auto">
            {chips.length > 0 && <Segments label="按状态筛选" value={status} onPick={(key) => narrow(setStatus)(status === key ? "all" : key)} options={chips} />}
          </div>
        )}
        <Button variant="outline" disabled={!nodes.length} onClick={() => setGrouping(true)}>
          <Layers /> 分组
        </Button>
        <Button variant="outline" disabled={!nodes.length} onClick={() => setTagging(true)}>
          <Tag /> 标签
        </Button>
        <Button variant="outline" disabled={!nodes.length} onClick={() => setBandwidths(true)}>
          <Gauge /> 带宽
        </Button>
        <Button variant="outline" disabled={!nodes.length} onClick={() => setHardware(true)}>
          <Cpu /> 硬件
        </Button>
        {/* An open window is visible from the list itself, so nobody has to
            remember they left one open. */}
        <Button variant="outline" disabled={!!refusal} onClick={() => { reg.sync(); setRegistering(true) }}>
          <Server /> 批量添加{reg.left > 0 && ` · ${Math.ceil(reg.left / 60)} 分`}
        </Button>
        <Button disabled={!!refusal} onClick={() => setCreating(true)}>
          <Plus /> 添加节点
        </Button>
      </div>

      <Card className="overflow-x-auto p-0">
        <Table className={frozen ? "table-fixed" : ""} style={frozen ? { minWidth: frozen.width } : undefined}>
          <TableHeader>
            {/* Percentages, or the address column swallows every spare pixel
                and pushes status across the table. */}
            <TableRow ref={head}>
              <TableHead className="w-[24%]" style={col(0)}>
                {nodes.length > 1 ? (
                  <button
                    type="button"
                    className="-mx-1 inline-flex items-center gap-1 rounded px-1 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    title={groupsOf(nodes).length ? "按分组名、再按名称排序" : "按名称排序"}
                    onClick={() => {
                      const ids = drag.order.map((n) => n.id).join()
                      if (byName(drag.order).map((n) => n.id).join() === ids) toast("已经是按名称排的顺序")
                      else setSorting(true)
                    }}
                  >
                    名称 <ArrowDownAZ className="size-3.5" />
                  </button>
                ) : (
                  "名称"
                )}
              </TableHead>
              <TableHead className="w-[17%]" style={col(1)}>IP</TableHead>
              <TableHead className="w-[10%]" style={col(2)}>状态</TableHead>
              <TableHead className="w-[15%]" style={col(3)}>流量</TableHead>
              <TableHead className="w-[10%]" style={col(4)}>带宽</TableHead>
              {/* Below xl the expiry date moves under the price: eight
                  columns leave a 1024px window no room for names. */}
              <TableHead className="w-[10%]" style={col(5)}>价格<span className="xl:hidden"> / 到期</span></TableHead>
              <TableHead className="hidden w-[10%] xl:table-cell" style={col(6)}>到期</TableHead>
              <TableHead className="text-right" style={col(7)}>操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((n) => {
              const row = drag.row(n.id)
              return (
                <NodeRow
                  key={n.id}
                  id={n.id}
                  name={n.name}
                  country={n.country}
                  countryPin={!!n.country_pin}
                  group={n.group ?? ""}
                  tags={n.tags ?? []}
                  route={n.route ?? null}
                  addresses={n.addresses ?? []}
                  online={n.online}
                  isPublic={n.public}
                  silentFor={!n.online && n.last_seen_ago !== null && n.last_seen_ago >= 60 ? uptime(n.last_seen_ago) : ""}
                  used={bytes(n.month_used, undefined, n.traffic_base)}
                  tone={trafficTone(n, warnAt)}
                  limit={n.traffic_limit > 0 ? bytes(n.traffic_limit, undefined, n.traffic_base) : FOREVER}
                  bandwidth={(n.bandwidth ?? "").trim()}
                  price={n.price > 0 ? money(n.price, n.currency) : "免费"}
                  expires={n.expires_at || FOREVER}
                  rowClass={row.className}
                  dragged={row["data-dragging"]}
                  searching={searching}
                  refused={!!refusal}
                  events={events}
                />
              )
            })}
          </TableBody>
        </Table>
        {/* Below the table rather than a row spanning it: below xl the span
            would count the hidden expiry column and add a column of its own. */}
        {!visible.length && (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {!nodes.length ? "还没有节点，右上角添加" : picked && found.length ? `当前没有${picked.label}的节点` : "没有匹配的节点"}
          </p>
        )}
      </Card>

      {creating && (
        <CreateNode
          onClose={() => setCreating(false)}
          onSaved={(id) => { reveal.current = { id }; refresh() }}
        />
      )}
      {editing && (
        <NodeForm
          node={editing}
          nodes={nodes}
          onClose={() => setEditing(null)}
          onSaved={(group) => followGroup(editing.id, group)}
        />
      )}
      {sorting && (
        <ConfirmDialog
          title="按名称重新排序？"
          description={`全部 ${nodes.length} 台节点将${groupsOf(nodes).length ? "先按分组名、组内再按名称" : "按名称"}重排${groupsOf(nodes).length ? "，未分组的排在最后" : ""}。当前的顺序会被替换，公开页同步变化；排序后 15 秒内可在提示里撤销。`}
          confirmLabel="排序"
          onClose={() => setSorting(false)}
          onConfirm={sortByName}
        />
      )}
      {grouping && <GroupDialog nodes={drag.order} onClose={() => setGrouping(false)} onSaved={followGroup} />}
      {tagging && <TagsDialog nodes={drag.order} onClose={() => setTagging(false)} onSaved={refresh} />}
      {bandwidths && <BandwidthDialog nodes={drag.order} onClose={() => setBandwidths(false)} onSaved={refresh} />}
      {hardware && <HardwareDialog nodes={drag.order} onClose={() => setHardware(false)} onSaved={refresh} />}
      {routeNodeId !== null && (() => {
        const activeRouteNode = nodes.find((n) => n.id === routeNodeId)
        return activeRouteNode ? (
          <NodeRouteDialog
            key={activeRouteNode.id}
            node={activeRouteNode}
            onClose={() => setRouteNodeId(null)}
            onRetested={refresh}
          />
        ) : null
      })()}
      {registering && <RegisterDialog site={site} reg={reg} onClose={() => { setRegistering(false); refresh() }} />}

      {installing && (
        <InstallDialog
          node={installing}
          site={site}
          onClose={() => setInstalling(null)}
          onRotated={refresh}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`删除节点「${deleting.name}」？`}
          description="历史指标、流量记录和凭证一并删除，不可恢复。"
          confirmLabel="删除节点"
          busy={removing}
          onClose={() => setDeleting(null)}
          onConfirm={remove}
        >
          {/* Deleting the node leaves the agent running on the machine, retrying
              with a token the hub no longer accepts. */}
          {uninstall && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-sm font-medium">卸载 agent</Label>
                <Button variant="ghost" size="sm" onClick={() => copy(uninstall)}>
                  <Copy className="size-4" /> 复制
                </Button>
              </div>
              <Command>{uninstall}</Command>
              <p className="text-xs text-muted-foreground">
                在这台机器上以 root 执行，停止 agent，删除二进制、env 文件和服务文件。
              </p>
            </div>
          )}
        </ConfirmDialog>
      )}
    </div>
  )
}
