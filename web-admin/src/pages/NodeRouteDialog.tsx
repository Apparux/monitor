import { useCallback, useEffect, useRef, useState } from "react"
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
  ApiError,
  CARRIER_LABELS,
  DEFAULT_ROUTE_REGION,
  normalizeNodeRouteDetail,
  ROUTE_CARRIERS,
  ROUTE_FAMILIES,
  routeBadgeClass,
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
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const clearPoll = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  const fetchRoute = useCallback(async () => {
    try {
      const raw = await api<unknown>(`/nodes/${node.id}/route`)
      const parsed = normalizeNodeRouteDetail(raw)
      return { ok: true as const, data: parsed }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        return {
          ok: true as const,
          data: {
            tested_at: null,
            region: node.route?.region?.trim() || DEFAULT_ROUTE_REGION,
            pending: Boolean(node.route?.pending),
            results: [],
          },
        }
      }
      return {
        ok: false as const,
        error: e instanceof Error ? e.message : "加载回程结果失败",
      }
    }
  }, [node.id, node.route?.pending, node.route?.region])

  const reload = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true)
        setError(null)
      }
      const res = await fetchRoute()
      if (res.ok) {
        setDetail(res.data)
        setError(null)
        if (!res.data.pending) clearPoll()
      } else if (!silent) {
        setError(res.error)
      }
      if (!silent) setLoading(false)
    },
    [clearPoll, fetchRoute],
  )

  useEffect(() => {
    let cancelled = false
    void fetchRoute().then((res) => {
      if (cancelled) return
      if (res.ok) {
        setDetail(res.data)
        setError(null)
        if (!res.data.pending) clearPoll()
      } else {
        setError(res.error)
      }
      setLoading(false)
    })
    return () => {
      cancelled = true
      clearPoll()
    }
  }, [clearPoll, fetchRoute])

  // Also reload when WS pushes a newer tested_at or clears pending
  const lastPushTestedAt = node.route?.tested_at ?? null
  const lastPushPending = Boolean(node.route?.pending)
  useEffect(() => {
    if (!lastPushTestedAt || lastPushPending) return
    let cancelled = false
    void fetchRoute().then((res) => {
      if (cancelled || !res.ok) return
      setDetail(res.data)
      if (!res.data.pending) clearPoll()
    })
    return () => {
      cancelled = true
    }
  }, [clearPoll, fetchRoute, lastPushPending, lastPushTestedAt])

  const isPending = retesting || Boolean(detail?.pending || node.route?.pending)

  async function triggerRetest() {
    if (isPending) return
    setRetesting(true)
    try {
      await api(`/nodes/${node.id}/route-test`, { method: "POST" })
      toast.success("已下发回程检测任务")
      setDetail((prev) =>
        prev
          ? { ...prev, pending: true }
          : {
              tested_at: node.route?.tested_at ?? null,
              region: node.route?.region?.trim() || DEFAULT_ROUTE_REGION,
              pending: true,
              results: [],
            },
      )
      onRetested()
      clearPoll()
      let ticks = 0
      pollTimerRef.current = setInterval(() => {
        ticks += 1
        void reload(true)
        if (ticks >= 12) clearPoll()
      }, 3000)
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.status === 409) {
          toast.error(e.message || "节点当前离线，无法重测")
        } else if (e.status === 429) {
          toast.error(e.message || "重测冷却中，同节点 60 秒内仅可触发一次")
        } else {
          toast.error(e.message)
        }
      } else {
        toast.error((e as Error).message || "触发重测失败")
      }
    } finally {
      setRetesting(false)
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
                disabled={loading}
                onClick={() => void reload(false)}
              >
                刷新视图
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isPending || !node.online}
                title={!node.online ? "节点离线，无法重测" : "立即触发 agent 重新检测回程"}
                onClick={() => void triggerRetest()}
              >
                <RefreshCw className={isPending ? "animate-spin" : ""} />
                {isPending ? "检测中…" : "重测"}
              </Button>
            </span>
          </DialogDescription>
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
              <Button size="xs" variant="outline" onClick={() => void reload(false)}>
                重试
              </Button>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {SLOTS.map(({ carrier, family }) => {
                const item = bySlot.get(`${carrier}:${family}`)
                const routeText = item?.route
                  ? `${item.route}${item.inferred ? "*" : ""}`
                  : null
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
                      {routeText ? (
                        <Badge
                          variant="outline"
                          className={`font-medium ${routeBadgeClass(item?.route)}`}
                          title={item?.inferred ? "依据特征推断" : undefined}
                        >
                          {routeText}
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="font-normal text-muted-foreground">
                          无结果
                        </Badge>
                      )}
                    </div>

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
