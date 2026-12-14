import { useEffect, useRef, useState } from "react"
import { AlertCircle, Copy, RefreshCw, Route } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

import { copy } from "@/components/common"
import { nameText } from "@/components/pickers"
import {
  api,
  CARRIER_LABELS,
  DEFAULT_ROUTE_REGION,
  formatRouteLabel,
  formatRouteTooltip,
  isUnknownRoute,
  normalizeNodeRouteDetail,
  ROUTE_CARRIERS,
  ROUTE_FAMILIES,
  routeBadgeClass,
  UNKNOWN_ROUTE_BADGE_TEXT,
  UNKNOWN_ROUTE_DESCRIPTION,
  type Node,
  type NodeRouteDetail,
  type RouteCarrier,
  type RouteFamily,
  type RouteProbeResultItem,
} from "@/lib/api"

const SLOTS: { carrier: RouteCarrier; family: RouteFamily }[] = ROUTE_FAMILIES.flatMap((family) =>
  ROUTE_CARRIERS.map((carrier) => ({ carrier, family })),
)

function formatDateTime(ts: number | null): string {
  if (!ts || !Number.isFinite(ts)) return "尚未检测"
  const ms = ts > 1_000_000_000_000 ? ts : ts * 1000
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return "尚未检测"
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function slotTitle(region: string, carrier: RouteCarrier, family: RouteFamily): string {
  const base = `${region || DEFAULT_ROUTE_REGION}${CARRIER_LABELS[carrier]}`
  return family === "v6" ? `${base} V6` : `${base} V4`
}

export function NodeRouteDialog({
  node,
  onClose,
  onRetested,
}: {
  node: Node
  onClose: () => void
  onRetested: () => void
}) {
  const [detail, setDetail] = useState<NodeRouteDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [retesting, setRetesting] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const post = useRef<AbortController | null>(null)
  const expected = useRef<string | undefined>(undefined)
  const [notice, setNotice] = useState("")

  useEffect(() => () => post.current?.abort(), [])

  useEffect(() => {
    if (retesting) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>

    async function read() {
      try {
        const raw = await api<unknown>(`/nodes/${node.id}/route`, { signal })
        if (signal.aborted) return
        const current = normalizeNodeRouteDetail(raw)
        setDetail(current)
        setLoading(false)
        setError(null)
        if (current.pending && node.online) {
          expected.current = current.pending_request_id ?? expected.current
          setNotice("")
          timer = setTimeout(read, 3000)
          return
        }
        if (expected.current) {
          const completed = current.completed_request_id === expected.current
          setNotice(completed ? "" : node.online ? "检测中断或超时，未收到新结果" : "节点已离线，检测中断")
          expected.current = undefined
        }
        if (node.online && current.can_retest === false) timer = setTimeout(read, 3000)
      } catch (e) {
        if (signal.aborted) return
        setLoading(false)
        setError((e as Error).message)
      }
    }
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [node.id, node.online, node.route?.pending, node.route?.tested_at, node.route?.completed_request_id,
    node.route?.can_retest, refresh, retesting])

  const isPending = retesting || Boolean(node.online && !error && detail?.pending)
  const cooling = !isPending && (node.route?.can_retest === false || detail?.can_retest === false)
  const reload = () => setRefresh((value) => value + 1)

  async function triggerRetest() {
    const controller = new AbortController()
    post.current = controller
    setRetesting(true)
    setNotice("")
    try {
      const accepted = await api<{ request_id?: string }>(`/nodes/${node.id}/route-test`, {
        method: "POST", signal: controller.signal,
      })
      if (controller.signal.aborted) return
      expected.current = accepted?.request_id
      setDetail((prev) => prev && { ...prev, pending: true })
      onRetested()
    } catch (e) {
      if (!controller.signal.aborted) toast.error((e as Error).message)
    } finally {
      if (!controller.signal.aborted) setRetesting(false)
    }
  }

  const region = detail?.region || node.route?.region?.trim() || DEFAULT_ROUTE_REGION
  const testedAt = detail?.tested_at ?? node.route?.tested_at ?? null
  const bySlot = new Map<string, RouteProbeResultItem>()
  for (const item of detail?.results ?? []) {
    bySlot.set(`${item.carrier}:${item.family}`, item)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="flex flex-col gap-0 overflow-hidden p-0 sm:max-h-[min(46rem,calc(100dvh-2rem))] sm:max-w-3xl"
      >
        <DialogHeader className="gap-2 border-b px-6 pt-6 pb-4">
          <div className="flex flex-wrap items-center gap-2 pr-6">
            <Route className="size-4 text-muted-foreground" />
            <DialogTitle>{nameText(node.name)} · 回程线路</DialogTitle>
            <Badge variant={node.online ? "default" : "secondary"} className="font-normal">
              {node.online ? "在线" : "离线"}
            </Badge>
            {isPending && (
              <Badge variant="outline" className="gap-1 font-normal">
                <RefreshCw className="size-3 animate-spin" /> 检测中
              </Badge>
            )}
          </div>
          <DialogDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>
              目标地区：{region} · 检测时间：
              <span className="tnum">{formatDateTime(testedAt)}</span>
            </span>
            <span className="flex items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={loading || retesting}
                onClick={reload}
              >
                刷新视图
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={loading || Boolean(error) || isPending || cooling || !node.online}
                title={!node.online ? "节点离线，无法重测" : "立即触发 agent 重新检测回程"}
                onClick={() => void triggerRetest()}
              >
                <RefreshCw className={isPending ? "animate-spin" : ""} />
                {isPending ? "检测中…" : cooling && node.online ? "冷却中" : "重测"}
              </Button>
            </span>
          </DialogDescription>
          {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4 [scrollbar-gutter:stable]">
          {loading ? (
            <p className="py-10 text-center text-sm text-muted-foreground">正在加载回程结果…</p>
          ) : error ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
              <span className="flex items-center gap-2">
                <AlertCircle className="size-4 shrink-0" />
                {error}
              </span>
              <Button size="xs" variant="outline" onClick={reload}>
                重试
              </Button>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {SLOTS.map(({ carrier, family }) => {
                const item = bySlot.get(`${carrier}:${family}`)
                const routeLabel = formatRouteLabel(item)
                const isUnknown = isUnknownRoute(item?.route)
                const tooltip = formatRouteTooltip(item, carrier, family)
                const hops = item?.hops ?? []
                return (
                  <div
                    key={`${carrier}:${family}`}
                    className="flex flex-col gap-2.5 rounded-lg border bg-muted/20 p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium">
                        {slotTitle(region, carrier, family)}
                      </span>
                      <Badge
                        variant="outline"
                        className={`${routeLabel && !isUnknown ? "font-medium" : "font-normal"} ${routeBadgeClass(item?.route)}`}
                        title={tooltip}
                      >
                        {routeLabel ?? UNKNOWN_ROUTE_BADGE_TEXT}
                      </Badge>
                    </div>

                    {isUnknown && (
                      <p className="text-xs text-muted-foreground">
                        {UNKNOWN_ROUTE_DESCRIPTION}
                      </p>
                    )}

                    {item?.error && (
                      <div className="flex items-start gap-1.5 rounded-md border border-destructive/25 bg-destructive/5 px-2.5 py-1.5 text-xs text-destructive">
                        <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                        <span className="break-all">错误：{item.error}</span>
                      </div>
                    )}

                    {hops.length > 0 ? (
                      <details className="rounded-md border bg-background/60 px-2.5 py-2" open={hops.length <= 14}>
                        <summary className="flex cursor-pointer items-center justify-between gap-2 text-xs text-muted-foreground select-none">
                          <span>路径跳点（{hops.length} 跳）</span>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className="h-5 px-1.5 text-[11px]"
                            onClick={(e) => {
                              e.preventDefault()
                              e.stopPropagation()
                              copy(hops.join("\n"), "已复制跳点列表")
                            }}
                          >
                            <Copy className="size-3" /> 复制
                          </Button>
                        </summary>
                        <ol className="tnum mt-2 max-h-44 space-y-0.5 overflow-y-auto font-mono text-[11px] leading-relaxed text-muted-foreground">
                          {hops.map((hop, idx) => (
                            <li key={`${idx}-${hop}`} className="flex gap-2">
                              <span className="w-5 shrink-0 text-right opacity-60">{idx + 1}.</span>
                              <span className="break-all text-foreground/85">{hop}</span>
                            </li>
                          ))}
                        </ol>
                      </details>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {item?.error ? "无可用跳点记录" : "暂无跳点数据"}
                      </p>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <DialogFooter className="border-t px-6 py-4">
          <Button type="button" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
