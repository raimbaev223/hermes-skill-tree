/**
 * Project Tree — проект как дерево в стиле Path of Exile 1.
 *
 * Панель: радиальная паутина. Центр — проект (килстоун), от него лучатся ветки
 * на каждый сервис, внутри — подгруппы модулей, вдоль троп — сокеты модулей.
 * Данные: бэкенд плагина skill-tree (REST /graph), кэш на стороне гейтвея.
 *
 * v11:
 *  - читабельные подписи: экранно-постоянный размер, halo-обводка, коллизии
 *    скрываются, короткие человеческие имена групп/модулей;
 *  - карточка выделенного узла справа: тип узла, детерминированное пояснение,
 *    LLM-саммари (для модулей), API-ручки, связи и HTTP-связи сервисов;
 *  - кликабельны все узлы (проект/сервис/группа/модуль/функция/класс/инстанс);
 *  - связи выбранного узла рисуются дугами на графе, клик по связи в карточке
 *    переводит камеру и раскрывает модуль-родителя при необходимости;
 *  - авто-обновление: ввод пути не дёргает /graph на каждый символ, после
 *    refetch сбрасываются устаревшие summary/descriptions, имена догенерируются
 *    до конца с прогрессом и явной ошибкой.
 */

import {
  cn, host, useQuery, usePluginI18n,
  Button, GlyphSpinner, EmptyState, ErrorState, Codicon,
  queryClient,
  ROUTES_AREA, SIDEBAR_NAV_AREA, PALETTE_AREA,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { Component, useCallback, useEffect, useMemo, useRef, useState } from 'react'

const ID = 'skill-tree'
const DEFAULT_REPO = ''

// Диапазон зума: меньше 0.3 дерево превращается в точку, больше 2.5 —
// пользователь «проваливается» в один сокет и теряется.
const ZOOM_MIN = 0.3
const ZOOM_MAX = 2.5

// LOD-пороги (по зуму view.k): подписи обычных модулей — с LOD_FAR,
// api/core — с LOD_NEAR; hover/selected — всегда.
const LOD_FAR = 0.62
const LOD_NEAR = 0.4

// Размеры подписей в ЭКРАННЫХ пикселях (в SVG делятся на view.k).
const LABEL_PX = 11
const GROUP_LABEL_PX = 10.5
const SERVICE_LABEL_PX = 13
const CENTER_LABEL_PX = 14

// Цвета бейджей HTTP-методов (карточка узла)
const METHOD_COLORS = {
  GET: '#22c55e', POST: '#3b82f6', PUT: '#f59e0b', DELETE: '#ef4444',
  PATCH: '#a855f7', WEBSOCKET: '#06b6d4', ALL: '#94a3b8',
  OPTIONS: '#94a3b8', HEAD: '#94a3b8',
}

const CORE_COLOR = '#38bdf8'

const ACRONYMS = {
  api: 'API', http: 'HTTP', https: 'HTTPS', url: 'URL', uri: 'URI', id: 'ID',
  uuid: 'UUID', ai: 'AI', llm: 'LLM', ui: 'UI', ux: 'UX', js: 'JS', ts: 'TS',
  ws: 'WS', css: 'CSS', html: 'HTML', json: 'JSON', yaml: 'YAML', sql: 'SQL',
  db: 'DB', cli: 'CLI', sdk: 'SDK', jwt: 'JWT', oauth: 'OAuth', tg: 'TG',
  vk: 'VK', pdf: 'PDF', csv: 'CSV', sms: 'SMS', mcp: 'MCP',
}

const GENERIC_SEGMENTS = new Set([
  'router', 'main', 'index', 'urls', 'views', 'handlers', 'controller',
  'controllers', 'api', 'core', 'utils', 'helpers', 'models', 'schemas',
  'services', 'tasks', 'events', 'routes', 'deps', 'middleware',
])

const KIND_LABELS = {
  center: 'Проект', service: 'Сервис', group: 'Группа модулей', module: 'Модуль',
  function: 'Функция', class: 'Класс', instance: 'Инстанс',
}

const EDGE_KIND_LABELS = { import: 'импорт', call: 'вызов', http: 'HTTP' }

// ---------------------------------------------------------------- helpers

function prettifySegment(seg) {
  const out = []
  for (const w of String(seg || '').split(/[-_\s]+/).filter(Boolean)) {
    for (const p of w.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(' ')) {
      if (!p) continue
      const low = p.toLowerCase()
      if (ACRONYMS[low]) out.push(ACRONYMS[low])
      else if (p.length > 1 && p.length <= 5 && p === p.toUpperCase()) out.push(p)
      else out.push(p[0].toUpperCase() + p.slice(1))
    }
  }
  return out.join(' ')
}

/** Короткое читаемое имя модуля из dotted-пути (fallback, если нет human_name). */
function shortModuleName(dotted) {
  const parts = String(dotted || '').split('.').filter(Boolean)
  const stem = parts[parts.length - 1] || dotted
  if (GENERIC_SEGMENTS.has(stem.toLowerCase()) && parts.length >= 2) {
    return prettifySegment(parts[parts.length - 2])
  }
  return prettifySegment(stem) || String(dotted || '')
}

/** Короткая подпись группы: app.modules.finance → Finance. */
function shortGroupLabel(key) {
  if (key === '(root)') return 'Корень'
  const parts = String(key || '').split('.').filter(Boolean)
  return prettifySegment(parts[parts.length - 1] || key)
}

function pkgKey(id) {
  // "forge-api:app.modules.auth.router" -> "app.modules.auth"; "main" -> "(root)"
  const dotted = id.split(':').slice(1).join(':')
  const parts = dotted.split('.')
  if (parts.length === 1) return '(root)'
  return parts.slice(0, -1).join('.')
}

function polar(angleDeg, r) {
  const a = (angleDeg * Math.PI) / 180
  return { x: Math.cos(a) * r, y: Math.sin(a) * r }
}

/** Найти module-узел-родителя для функции/класса/инстанса. */
function moduleAncestorId(graphNodeById, start) {
  let cur = start
  const seen = new Set()
  while (cur && !seen.has(cur.id)) {
    if (cur.kind === 'module') return cur.id
    seen.add(cur.id)
    cur = cur.parent ? graphNodeById[cur.parent] : null
  }
  if (!start?.id) return null
  // фолбэк по id: <service>:<dotted...> — ищем самый длинный module-префикс
  const colon = start.id.indexOf(':')
  if (colon < 0) return null
  const service = start.id.slice(0, colon)
  const dotted = start.id.slice(colon + 1)
  const parts = dotted.split('.')
  for (let i = parts.length - 1; i > 0; i--) {
    const cand = `${service}:${parts.slice(0, i).join('.')}`
    const n = graphNodeById[cand]
    if (n && n.kind === 'module') return cand
  }
  return null
}

function edgeKindLabel(k) {
  return EDGE_KIND_LABELS[k] || k || 'связь'
}

/** Русская форма числительного: 1 функция / 2 функции / 5 функций. */
function pluralRu(n, forms) {
  const m10 = n % 10
  const m100 = n % 100
  if (m10 === 1 && m100 !== 11) return forms[0]
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return forms[1]
  return forms[2]
}

// ---------------------------------------------------------------- layout

const GROUP_MAX = 18 // модулей на тропу; больше — дробим на подгруппы

/**
 * Лёгкое детерминированное отталкивание: итеративно разносит точки ближе
 * minDist друг от друга и держит их в радиальном шеллe [minR, maxR].
 */
function relaxModules(pts, minDist, iters, minR, maxR) {
  for (let it = 0; it < iters; it++) {
    let moved = false
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const a = pts[i]
        const b = pts[j]
        let dx = b.x - a.x
        let dy = b.y - a.y
        let d = Math.hypot(dx, dy)
        if (d >= minDist) continue
        if (d < 0.001) {
          dx = i % 2 ? 0.5 : -0.5
          dy = 0.5
          d = 0.7
        }
        const push = (minDist - d) / 2
        const ux = dx / d
        const uy = dy / d
        a.x -= ux * push
        a.y -= uy * push
        b.x += ux * push
        b.y += uy * push
        moved = true
      }
    }
    for (const p of pts) {
      const r = Math.hypot(p.x, p.y)
      if (r < minR || r > maxR) {
        const cl = Math.min(maxR, Math.max(minR, r))
        const s = cl / (r || 1)
        p.x *= s
        p.y *= s
      }
    }
    if (!moved) break
  }
}

function moduleRadius(badge) {
  if (badge === 'api') return 4
  if (badge === 'core') return 4.2
  if (badge === 'entry') return 3.4
  return 3
}

/**
 * Детерминированная радиальная раскладка:
 * центр (0,0) → сервисы по кругу → подгруппы в клине сервиса → модули веером
 * по сектору подгруппы, длинные тропы — 2–4 параллельные дуги + отталкивание.
 */
function computeLayout(graph) {
  const services = graph.nodes.filter((n) => n.kind === 'service')
  const modules = graph.nodes.filter((n) => n.kind === 'module')
  const byService = {}
  for (const m of modules) {
    ;(byService[m.service] ??= []).push(m)
  }

  const nodes = []
  const edges = []
  nodes.push({ id: '__center__', kind: 'center', x: 0, y: 0, r: 20, label: graph.meta?.project || 'project' })

  const n = services.length || 1
  for (const [si, svc] of services.entries()) {
    const angle = -90 + (si * 360) / n
    const svcPos = polar(angle, 170)
    nodes.push({ id: svc.id, kind: 'service', x: svcPos.x, y: svcPos.y, r: 13, label: svc.name, angle, node: svc })
    edges.push({ from: '__center__', to: svc.id, weight: 2 })

    const svcMods = (byService[svc.name] || []).slice().sort((a, b) => a.id.localeCompare(b.id))
    const groups = new Map()
    for (const m of svcMods) {
      const key = pkgKey(m.id)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(m)
    }
    // дробим переполненные группы по следующему сегменту; подгруппы с тем же
    // ключом, что и существующая группа, сливаем — иначе два узла с одним id
    const merged = new Map()
    const addGroup = (key, mods) => {
      const cur = merged.get(key)
      if (cur) cur.mods.push(...mods)
      else merged.set(key, { key, mods: mods.slice() })
    }
    for (const [key, mods] of groups) {
      if (mods.length <= GROUP_MAX || key === '(root)') {
        addGroup(key, mods)
        continue
      }
      const sub = new Map()
      for (const m of mods) {
        const dotted = m.id.split(':').slice(1).join(':')
        const rest = dotted.split('.').slice(key.split('.').length)
        const sk = `${key}.${rest[0] || '(root)'}`
        if (!sub.has(sk)) sub.set(sk, [])
        sub.get(sk).push(m)
      }
      for (const [sk, sMods] of sub) addGroup(sk, sMods)
    }
    const finalGroups = [...merged.values()].map((g) => ({
      key: g.key, mods: g.mods.slice().sort((a, b) => a.id.localeCompare(b.id)),
    }))

    const gk = finalGroups.length || 1
    const wedge = (360 / n) * 0.72
    const svcPts = []

    finalGroups.forEach((g, gi) => {
      const gAngle = angle - wedge / 2 + (wedge * (gi + 0.5)) / gk
      const gPos = polar(gAngle, 340)
      const gId = `${svc.id}|${g.key}`
      nodes.push({
        id: gId, kind: 'group', x: gPos.x, y: gPos.y, r: 6.5,
        label: shortGroupLabel(g.key), fullKey: g.key, count: g.mods.length,
        service: svc.name, angle: gAngle,
      })
      edges.push({ from: svc.id, to: gId, weight: 1 })

      const mods = g.mods
      const count = mods.length
      const bands = count > 24 ? 4 : count > 12 ? 3 : count > 6 ? 2 : 1
      const sector = (wedge / gk) * 0.9
      const r0 = 445
      const bandStep = 58
      mods.forEach((m, mi) => {
        const band = bands === 1 ? 0 : mi % bands
        const j = bands === 1 ? mi : Math.floor(mi / bands)
        const perBand = bands === 1 ? count : Math.ceil(count / bands)
        const fan = perBand <= 1 ? 0 : (j / (perBand - 1)) * 2 - 1
        const jitter = band === 1 ? (fan >= 0 ? 0.9 : -0.9) : 0
        const mAngle = gAngle + (fan * sector) / 2 + jitter
        const mR = r0 + band * bandStep + (band % 2) * 9 + (bands === 1 ? (mi % 2) * 12 : 0)
        const badge = m.role_badge || 'regular'
        const mPos = polar(mAngle, mR)
        const dotted = m.id.split(':').slice(1).join(':')
        const pt = {
          id: m.id, kind: 'module', x: mPos.x, y: mPos.y,
          r: moduleRadius(badge), label: dotted, code: dotted,
          human: m.human_name || shortModuleName(dotted),
          node: m, badge, angle: mAngle, groupId: gId, service: m.service,
        }
        svcPts.push(pt)
        edges.push({ from: gId, to: m.id, weight: 0.6 })
      })
    })

    relaxModules(svcPts, 24, 6, 435, 655)
    nodes.push(...svcPts)
  }

  // t10: кросс-сервисные HTTP-связи (service → service) — рисуются пунктиром
  const nodeIds = new Set(nodes.map((x) => x.id))
  for (const e of graph.edges || []) {
    if (e.kind === 'http' && nodeIds.has(e.from) && nodeIds.has(e.to)) {
      edges.push({ from: e.from, to: e.to, weight: 3, kind: 'http', via: e.via || 'HTTP' })
    }
  }

  return { nodes, edges }
}

// ---------------------------------------------------------------- colors

function hexToRgba(hex, alpha) {
  let h = (hex || '').trim()
  if (h.startsWith('#')) h = h.slice(1)
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  if (h.length !== 6) return `rgba(148, 163, 184, ${alpha})`
  const r = parseInt(h.slice(0, 2), 16)
  const g = parseInt(h.slice(2, 4), 16)
  const b = parseInt(h.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function useThemeColors(ref) {
  const [colors, setColors] = useState(null)
  useEffect(() => {
    if (!ref.current) return
    const cs = getComputedStyle(ref.current)
    const read = (name, fallback) => cs.getPropertyValue(name).trim() || fallback
    setColors({
      accent: read('--ui-accent', '#d4a24e'),
      text: read('--ui-text-secondary', '#94a3b8'),
      textDim: read('--ui-text-tertiary', '#64748b'),
      stroke: read('--ui-stroke-secondary', '#334155'),
      bg: read('--ui-bg-primary', read('--ui-bg', '#0b0f17')),
    })
  }, [ref])
  return colors
}

// ---------------------------------------------------------------- card

function NodeCard({
  nd, gNode, graph, summary, descriptions, conns, httpConns, groupModules,
  serviceModules, modulePath, descBusy, nameMode, colors, onFocusNode, onClose,
  onCopy, copied,
}) {
  if (!nd) return null
  const kind = gNode?.kind || nd.kind
  const typeLabel = KIND_LABELS[kind] || 'Узел'
  const title = (kind === 'center'
    ? (graph?.meta?.project || nd.label || 'Проект')
    : kind === 'group'
      ? nd.label
      : (gNode?.human_name && (kind === 'module' || nameMode === 'human')
        ? gNode.human_name
        : gNode?.name || nd.label || gNode?.id || nd.id))
  const codeName = kind === 'center'
    ? (graph?.meta?.root || '')
    : kind === 'group'
      ? (nd.fullKey || nd.label || '')
      : (gNode?.id || nd.id || '')
  const showPath = gNode?.path || modulePath || ''

  const stats = graph?.meta?.stats || {}
  const eps = gNode?.endpoints || []
  const explained = summary?.endpoints_explained || gNode?.endpoints_explained || []
  const epDesc = (ep) => {
    const hit = explained.find((x) => x.method === ep.method && x.path === ep.path)
    return hit?.description || ep.docstring || ''
  }
  const descText = descriptions?.[gNode?.id] || gNode?.description || ''
  const docText = gNode?.docstring || ''
  const firstDocLine = docText ? (docText.split('\n').find((l) => l.trim()) || '').trim() : ''
  const parentNode = gNode?.parent ? (graphNodeByIdRef(graph, gNode.parent)) : null

  // Счётчики сервиса / группы / класса
  const serviceCounts = (svcName) => {
    let mods = 0, funcs = 0, classes = 0, endpoints = 0
    for (const n of graph?.nodes || []) {
      if (n.service !== svcName) continue
      if (n.kind === 'module') { mods++; endpoints += (n.endpoints || []).length }
      else if (n.kind === 'function') funcs++
      else if (n.kind === 'class') classes++
    }
    return { mods, funcs, classes, endpoints }
  }
  const sc = (kind === 'service' || kind === 'module') ? serviceCounts(gNode?.service || nd.label) : null
  const modFuncs = kind === 'module' ? (gNode?.endpoints ? eps.length : 0) : 0
  let modCounts = { funcs: 0, classes: 0 }
  if (kind === 'module') {
    for (const n of graph?.nodes || []) {
      if (n.parent === gNode?.id && n.kind === 'function') modCounts.funcs++
      if (n.parent === gNode?.id && n.kind === 'class') modCounts.classes++
    }
  }
  let classKids = 0
  if (kind === 'class') {
    for (const n of graph?.nodes || []) if (n.parent === gNode?.id) classKids++
  }

  let explanation = ''
  const cnt = (n, one, few, many) => `${n} ${pluralRu(n, [one, few, many])}`
  if (kind === 'center') {
    explanation = `Корень дерева проекта «${graph?.meta?.project || 'project'}». ` +
      `${cnt(stats.services || 0, 'сервис', 'сервиса', 'сервисов')}, ` +
      `${cnt(stats.module || 0, 'модуль', 'модуля', 'модулей')}, ` +
      `${cnt(stats.nodes || 0, 'узел', 'узла', 'узлов')}, ` +
      `${cnt(stats.edges || 0, 'связь', 'связи', 'связей')}.`
  } else if (kind === 'service') {
    explanation = `Сервис — каталог верхнего уровня «${gNode?.name || nd.label}». ` +
      `${cnt(sc.mods, 'модуль', 'модуля', 'модулей')}, ` +
      `${cnt(sc.funcs, 'функция', 'функции', 'функций')}, ` +
      `${cnt(sc.classes, 'класс', 'класса', 'классов')}, ` +
      `${cnt(sc.endpoints, 'API-ручка', 'API-ручки', 'API-ручек')}.`
  } else if (kind === 'group') {
    const gc = nd.count ?? (groupModules || []).length
    explanation = `Группа модулей пакета «${nd.fullKey || nd.label}»: ${cnt(gc, 'модуль', 'модуля', 'модулей')}.`
  } else if (kind === 'module') {
    explanation = `Модуль сервиса «${gNode?.service || ''}». ` +
      `${cnt(modCounts.funcs, 'функция', 'функции', 'функций')}, ` +
      `${cnt(modCounts.classes, 'класс', 'класса', 'классов')}` +
      `${eps.length ? `, ${cnt(eps.length, 'API-ручка', 'API-ручки', 'API-ручек')}` : ''}.`
  } else if (kind === 'function') {
    explanation = `Функция${parentNode ? ` в ${parentNode.kind === 'class' ? 'классе' : 'модуле'} «${parentNode.name}»` : ''}.`
  } else if (kind === 'class') {
    explanation = `Класс${parentNode ? ` в модуле «${parentNode.name}»` : ''}. Методов и вложенных функций: ${classKids}.`
  } else if (kind === 'instance') {
    explanation = `Инстанс (объект) модуля${gNode?.instance_of ? `: ${gNode.instance_of}` : ''}.`
  }

  const SectionTitle = ({ children }) => jsx('div', {
    className: 'mb-1 text-[0.625rem] font-semibold uppercase tracking-wide text-(--ui-text-quaternary)',
    children,
  })

  const rowBtn = (c, prefix, keyPrefix) => jsx('button', {
    type: 'button',
    className: 'truncate rounded px-1 py-0.5 text-left font-mono text-[0.625rem] text-(--ui-text-tertiary) hover:bg-white/5 hover:text-foreground',
    title: `${c.id} (${c.kindLabel || c.kind || ''})`,
    onClick: () => onFocusNode(c.id),
    children: [`${prefix} ${c.label || c.id}`, c.kindLabel ? jsx('span', { className: 'opacity-50', children: ` · ${c.kindLabel}` }) : null],
  }, `${keyPrefix}-${c.id}`)

  return jsxs('div', {
    className: 'absolute right-2 top-2 z-20 flex max-h-[calc(100%-1rem)] w-80 max-w-[calc(100%-1rem)] flex-col overflow-hidden rounded-lg border text-xs shadow-xl',
    style: {
      background: 'rgba(8, 10, 18, 0.95)',
      borderColor: hexToRgba(colors.accent, 0.35),
      boxShadow: `0 0 24px ${hexToRgba(colors.accent, 0.12)}, 0 8px 32px rgba(0,0,0,0.5)`,
      backdropFilter: 'blur(6px)',
    },
    onMouseDown: (e) => e.stopPropagation(),
    children: [
      // заголовок
      jsxs('div', {
        className: 'flex items-start gap-2 border-b px-3 py-2',
        style: { borderColor: hexToRgba(colors.accent, 0.2) },
        children: [
          jsxs('div', { className: 'min-w-0 flex-1', children: [
            jsx('div', { className: 'flex items-center gap-1.5', children: [
              jsx('span', {
                className: 'shrink-0 rounded border px-1 py-px font-mono text-[0.5625rem] uppercase tracking-wide',
                style: { color: colors.accent, borderColor: hexToRgba(colors.accent, 0.45), background: hexToRgba(colors.accent, 0.08) },
                children: typeLabel,
              }),
              jsx('div', {
                className: 'truncate text-sm font-semibold',
                style: { color: colors.accent },
                title: title,
                children: title,
              }),
            ] }),
            codeName ? jsx('div', {
              className: 'mt-0.5 truncate font-mono text-[0.625rem] text-(--ui-text-tertiary)',
              title: codeName,
              children: codeName,
            }) : null,
            showPath ? jsx('div', {
              className: 'truncate font-mono text-[0.5625rem] text-(--ui-text-quaternary)',
              title: showPath,
              children: showPath,
            }) : null,
          ] }),
          jsxs('div', { className: 'flex shrink-0 gap-1', children: [
            jsx('button', {
              type: 'button',
              title: 'Скопировать путь',
              className: 'rounded p-1 text-(--ui-text-tertiary) hover:text-foreground',
              onClick: () => onCopy(showPath || codeName || gNode?.id || nd.id),
              children: copied ? jsx(Codicon, { name: 'check' }) : jsx(Codicon, { name: 'copy' }),
            }),
            jsx('button', {
              type: 'button',
              title: 'Закрыть',
              className: 'rounded p-1 text-(--ui-text-tertiary) hover:text-foreground',
              onClick: onClose,
              children: jsx(Codicon, { name: 'close' }),
            }),
          ] }),
        ],
      }),
      // тело
      jsxs('div', { className: 'flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-2', children: [
        // Что это
        jsxs('div', { children: [
          jsx(SectionTitle, { children: 'Что это' }),
          jsx('div', { className: 'leading-relaxed text-(--ui-text-secondary)', children: explanation }),
        ] }),

        // LLM-саммари только для модуля
        kind === 'module' ? jsxs('div', { children: [
          jsx(SectionTitle, { children: 'Что делает этот модуль' }),
          summary?.status === 'loading'
            ? jsxs('div', { className: 'flex items-center gap-2 text-(--ui-text-tertiary)', children: [jsx(GlyphSpinner, {}), jsx('span', { children: 'спрашиваю ИИ…' })] })
            : summary?.status === 'error'
              ? jsxs('div', { className: 'text-(--ui-text-tertiary)', children: [
                  jsx('div', { children: 'саммари недоступно' }),
                  jsx('div', { className: 'mt-0.5 text-[0.625rem] text-(--ui-text-quaternary)', children: String(summary.error || '').slice(0, 160) }),
                ] })
              : (summary?.summary || gNode?.summary)
                ? jsx('div', { className: 'leading-relaxed text-(--ui-text-secondary)', children: summary?.summary || gNode?.summary })
                : jsx('div', { className: 'italic text-(--ui-text-quaternary)', children: 'саммари ещё не сгенерировано' }),
        ] }) : null,

        // Сигнатура и описание функции/класса
        (kind === 'function' || kind === 'class') ? jsxs('div', { children: [
          jsx(SectionTitle, { children: kind === 'function' ? 'Описание функции' : 'Описание класса' }),
          gNode?.signature ? jsx('div', {
            className: 'mb-1 break-all rounded bg-white/5 px-1.5 py-1 font-mono text-[0.625rem] text-(--ui-text-tertiary)',
            children: gNode.signature,
          }) : null,
          descText
            ? jsx('div', { className: 'leading-relaxed text-(--ui-text-secondary)', children: descText })
            : firstDocLine
              ? jsx('div', { className: 'leading-relaxed text-(--ui-text-secondary)', children: firstDocLine })
              : descBusy
                ? jsxs('div', { className: 'flex items-center gap-2 text-(--ui-text-tertiary)', children: [jsx(GlyphSpinner, {}), jsx('span', { children: 'описание генерируется…' })] })
                : jsx('div', { className: 'italic text-(--ui-text-quaternary)', children: kind === 'function' ? 'описание появится после раскрытия модуля' : 'описание не указано' }),
        ] }) : null,

        // Родитель (для функции/класса/инстанса)
        parentNode ? jsxs('div', { children: [
          jsx(SectionTitle, { children: 'Где находится' }),
          jsx('button', {
            type: 'button',
            className: 'truncate rounded px-1 py-0.5 text-left text-[0.6875rem] text-(--ui-text-tertiary) hover:bg-white/5 hover:text-foreground',
            title: parentNode.id,
            onClick: () => onFocusNode(parentNode.id),
            children: `↳ ${KIND_LABELS[parentNode.kind] || parentNode.kind}: ${parentNode.human_name || parentNode.name || parentNode.id}`,
          }, `parent-${parentNode.id}`),
        ] }) : null,

        // API-ручки модуля
        eps.length ? jsxs('div', { children: [
          jsx(SectionTitle, { children: `API-ручки (${eps.length})` }),
          jsx('div', { className: 'flex flex-col gap-1.5', children: eps.slice(0, 24).map((ep) => {
            const mc = METHOD_COLORS[ep.method] || '#94a3b8'
            const desc = epDesc(ep)
            return jsxs('div', { className: 'flex flex-col gap-0.5', children: [
              jsxs('div', { className: 'flex items-center gap-1.5', children: [
                jsx('span', {
                  className: 'rounded border px-1 font-mono text-[0.5625rem] font-bold',
                  style: { color: mc, borderColor: hexToRgba(mc, 0.5) },
                  children: ep.method,
                }),
                jsx('span', { className: 'truncate font-mono text-[0.6875rem] text-foreground', title: ep.path, children: ep.path }),
              ] }),
              desc ? jsx('div', { className: 'pl-1 text-[0.6875rem] leading-snug text-(--ui-text-tertiary)', children: desc }) : null,
            ] }, `${ep.method} ${ep.path} ${ep.handler}`)
          }) }),
          eps.length > 24 ? jsx('div', { className: 'mt-1 text-(--ui-text-quaternary)', children: `…и ещё ${eps.length - 24}` }) : null,
        ] }) : null,

        // Модули группы / сервиса
        (kind === 'group' && (groupModules || []).length) ? jsxs('div', { children: [
          jsx(SectionTitle, { children: `Модули (${groupModules.length})` }),
          jsx('div', { className: 'flex flex-col gap-0.5', children: groupModules.slice(0, 10).map((m) =>
            jsx('button', {
              type: 'button',
              className: 'truncate rounded px-1 py-0.5 text-left text-[0.6875rem] text-(--ui-text-tertiary) hover:bg-white/5 hover:text-foreground',
              title: m.node?.id || m.id,
              onClick: () => onFocusNode(m.id),
              children: (nameMode === 'human' && m.node?.human_name) || m.human || m.node?.name || m.label,
            }, `gm-${m.id}`)),
          }),
          groupModules.length > 10 ? jsx('div', { className: 'mt-1 text-[0.625rem] text-(--ui-text-quaternary)', children: `…и ещё ${groupModules.length - 10}` }) : null,
        ] }) : null,
        (kind === 'service' && (serviceModules || []).length) ? jsxs('div', { children: [
          jsx(SectionTitle, { children: `Модули сервиса (${serviceModules.length})` }),
          jsx('div', { className: 'flex flex-col gap-0.5', children: serviceModules.slice(0, 10).map((m) =>
            jsx('button', {
              type: 'button',
              className: 'truncate rounded px-1 py-0.5 text-left text-[0.6875rem] text-(--ui-text-tertiary) hover:bg-white/5 hover:text-foreground',
              title: m.node?.id || m.id,
              onClick: () => onFocusNode(m.id),
              children: (nameMode === 'human' && m.node?.human_name) || m.human || m.node?.name || m.label,
            }, `sm-${m.id}`)),
          }),
          serviceModules.length > 10 ? jsx('div', { className: 'mt-1 text-[0.625rem] text-(--ui-text-quaternary)', children: `…и ещё ${serviceModules.length - 10}` }) : null,
        ] }) : null,

        // Связи import/call
        conns && (conns.out.length || conns.inc.length) ? jsxs('div', { children: [
          jsx(SectionTitle, { children: 'Связи' }),
          jsxs('div', { className: 'flex flex-col gap-0.5', children: [
            ...conns.out.map((c) => rowBtn(c, '→', 'out')),
            ...conns.inc.map((c) => rowBtn(c, '←', 'in')),
          ] }),
          (conns.outTotal > conns.out.length || conns.incTotal > conns.inc.length)
            ? jsx('div', { className: 'mt-1 text-[0.625rem] text-(--ui-text-quaternary)', children: `показаны первые; всего: ${conns.outTotal} исход. / ${conns.incTotal} вход.` })
            : null,
        ] }) : null,

        // HTTP-связи сервиса
        httpConns && (httpConns.out.length || httpConns.inc.length) ? jsxs('div', { children: [
          jsx(SectionTitle, { children: 'HTTP-связи' }),
          jsxs('div', { className: 'flex flex-col gap-0.5', children: [
            ...httpConns.out.map((c) => jsx('button', {
              type: 'button',
              className: 'truncate rounded px-1 py-0.5 text-left font-mono text-[0.625rem] text-(--ui-text-tertiary) hover:bg-white/5 hover:text-foreground',
              title: `${c.id} · ${c.via}`,
              onClick: () => onFocusNode(c.id),
              children: `→ ${c.label} · ${c.via}`,
            }, `hout-${c.id}`)),
            ...httpConns.inc.map((c) => jsx('button', {
              type: 'button',
              className: 'truncate rounded px-1 py-0.5 text-left font-mono text-[0.625rem] text-(--ui-text-tertiary) hover:bg-white/5 hover:text-foreground',
              title: `${c.id} · ${c.via}`,
              onClick: () => onFocusNode(c.id),
              children: `← ${c.label} · ${c.via}`,
            }, `hin-${c.id}`)),
          ] }),
        ] }) : null,
      ] }),
    ],
  })
}

function graphNodeByIdRef(graph, id) {
  return (graph?.nodes || []).find((n) => n.id === id) || null
}

// ---------------------------------------------------------------- tree

function SkillTreeSvg({ graph, colors, search = '', serviceFilter = null, repo = '', nameMode = 'human', llm = null, onTrustWarning }) {
  const [expanded, setExpanded] = useState(() => new Set())
  const containerRef = useRef(null)
  const svgRef = useRef(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [view, setView] = useState({ x: 0, y: 0, k: 0.55 })
  const drag = useRef(null)
  const moved = useRef(false)
  const [hover, setHover] = useState(null) // {id, cx, cy}
  const [selectedId, setSelectedId] = useState(null)
  const [descriptions, setDescriptions] = useState({})
  const [summaries, setSummaries] = useState({}) // module_id -> {status, summary, endpoints_explained}
  const [descBusy, setDescBusy] = useState({}) // module_id -> bool
  const [copied, setCopied] = useState(false)
  const [pendingFocusId, setPendingFocusId] = useState(null)
  const inflight = useRef(new Set()) // id модулей с летящим /describe
  const descInflight = useRef(new Set()) // id модулей с летящим /descriptions
  const descRequested = useRef(new Set())

  const layout = useMemo(() => (graph ? computeLayout(graph) : null), [graph])

  const layoutNodeById = useMemo(() => {
    const m = {}
    for (const n of layout?.nodes || []) m[n.id] = n
    return m
  }, [layout])

  const graphNodeById = useMemo(() => {
    const m = {}
    for (const n of graph?.nodes || []) m[n.id] = n
    return m
  }, [graph])

  // parent id -> дети (функции/классы/методы/инстансы) — для орбит при раскрытии
  const childrenByParent = useMemo(() => {
    const map = new Map()
    for (const n of graph?.nodes || []) {
      if (!n.parent) continue
      if (!map.has(n.parent)) map.set(n.parent, [])
      map.get(n.parent).push(n)
    }
    return map
  }, [graph])

  const requestSummary = useCallback((moduleId, force = false) => {
    if (!moduleId || !repo) return
    if (inflight.current.has(moduleId)) return
    const known = summaries[moduleId]
    if (!force && known && known.status !== 'error') return
    inflight.current.add(moduleId)
    setSummaries((prev) => ({ ...prev, [moduleId]: { status: 'loading' } }))
    ctxDescribe(repo, moduleId, llm)
      .then((res) => {
        setSummaries((s) => ({
          ...s,
          [moduleId]: {
            status: 'done',
            summary: res?.summary || '',
            endpoints_explained: res?.endpoints_explained || [],
          },
        }))
        if (res?.descriptions) setDescriptions((prev2) => ({ ...prev2, ...res.descriptions }))
        if (res?.trust_warning && onTrustWarning) onTrustWarning(res.trust_warning)
      })
      .catch((err) => {
        setSummaries((s) => ({ ...s, [moduleId]: { status: 'error', error: String(err?.message || err) } }))
      })
      .finally(() => inflight.current.delete(moduleId))
  }, [repo, llm?.provider, llm?.model, onTrustWarning, summaries])

  const requestDescriptions = useCallback((moduleId) => {
    if (!moduleId || !repo || descRequested.current.has(moduleId)) return
    if (descInflight.current.has(moduleId)) return
    descRequested.current.add(moduleId)
    descInflight.current.add(moduleId)
    setDescBusy((prev) => ({ ...prev, [moduleId]: true }))
    ctxDescriptions(repo, moduleId, llm)
      .then((res) => {
        if (res?.descriptions) setDescriptions((prev) => ({ ...prev, ...res.descriptions }))
        if (res?.trust_warning && onTrustWarning) onTrustWarning(res.trust_warning)
      })
      .catch(() => { /* описания функций — необязательны */ })
      .finally(() => {
        descInflight.current.delete(moduleId)
        setDescBusy((prev) => ({ ...prev, [moduleId]: false }))
      })
  }, [repo, llm?.provider, llm?.model, onTrustWarning])

  const toggleExpand = useCallback((id) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  // Сброс устаревших LLM-данных при обновлении графа + перезапрос для выбранного модуля
  const graphVersion = graph?.meta?.key || graph?.meta?.generated_at || ''
  const layoutVersionRef = useRef(graphVersion)
  useEffect(() => {
    if (layoutVersionRef.current === graphVersion) return
    layoutVersionRef.current = graphVersion
    inflight.current.clear()
    descInflight.current.clear()
    descRequested.current.clear()
    setSummaries({})
    setDescriptions({})
    setDescBusy({})
  }, [graphVersion])

  // если выбранный узел исчез после обновления графа — закрыть карточку
  useEffect(() => {
    if (selectedId && !layoutNodeById[selectedId] && !(graph?.nodes || []).some((n) => n.id === selectedId)) {
      setSelectedId(null)
    }
  }, [selectedId, layoutNodeById, graph])

  // Орбиты раскрытых узлов: дети по кругу вокруг родителя (появляются с fade-in)
  const { orbitNodes, orbitEdges, posAll } = useMemo(() => {
    const posAll = {}
    for (const nd of layout?.nodes || []) posAll[nd.id] = nd
    const orbitNodes = []
    const orbitEdges = []
    if (layout) {
      for (const id of expanded) {
        const parent = posAll[id]
        if (!parent) continue
        const kids = childrenByParent.get(id) || []
        if (!kids.length) continue
        const baseAngle = Math.atan2(parent.y, parent.x) // от центра наружу
        const radius = Math.max(34, Math.min(130, 20 + kids.length * 2.2))
        kids.forEach((kid, i) => {
          const a = baseAngle + (i * 2 * Math.PI) / kids.length
          const kind = kid.kind === 'class' ? 'class' : kid.kind === 'instance' ? 'instance' : 'function'
          const on = {
            id: kid.id, kind, parentId: id,
            x: parent.x + Math.cos(a) * radius,
            y: parent.y + Math.sin(a) * radius,
            r: kind === 'class' ? 4.2 : kind === 'instance' ? 3 : 2.6,
            label: kid.name || kid.id.split(':').slice(1).join(':'),
            node: kid,
          }
          orbitNodes.push(on)
          posAll[kid.id] = on
          orbitEdges.push({ from: id, to: kid.id, weight: 0.5 })
        })
      }
    }
    return { orbitNodes, orbitEdges, posAll }
  }, [layout, expanded, childrenByParent])

  // после смены версии графа перезапросить саммари выбранного модуля
  const selectedNow = selectedId ? (posAll[selectedId] || null) : null

  useEffect(() => {
    if (!graphVersion) return
    if (selectedNow && selectedNow.node?.kind === 'module') {
      requestSummary(selectedNow.node.id, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphVersion])

  // Фокус камеры на узле (клик по связи в карточке / выбор цели)
  const centerOn = useCallback((nd) => {
    if (!nd || size.width <= 0 || size.height <= 0) return
    setView((v) => ({ ...v, x: size.width / 2 - nd.x * v.k, y: size.height / 2 - nd.y * v.k }))
  }, [size])

  const focusNode = useCallback((id) => {
    const nd = posAll[id]
    if (nd) {
      centerOn(nd)
      if (nd.parentId) {
        setExpanded((prev) => (prev.has(nd.parentId) ? prev : new Set(prev).add(nd.parentId)))
      }
      setSelectedId(id)
      const gn = nd.node
      if (gn?.kind === 'module') {
        requestSummary(id)
        requestDescriptions(id)
      } else if (gn) {
        const modId = moduleAncestorId(graphNodeById, gn)
        if (modId) requestDescriptions(modId)
      }
      return
    }
    const gn = graphNodeById[id]
    if (!gn) return
    const modId = gn.kind === 'module' ? gn.id : moduleAncestorId(graphNodeById, gn)
    const modNd = modId ? layoutNodeById[modId] : null
    if (!modNd) return
    setExpanded((prev) => (prev.has(modId) ? prev : new Set(prev).add(modId)))
    setSelectedId(modId)
    centerOn(modNd)
    requestSummary(modId)
    requestDescriptions(modId)
    setPendingFocusId(id)
  }, [posAll, size, graphNodeById, layoutNodeById, centerOn, requestSummary, requestDescriptions])

  // после раскрытия родителя — доцентрировать и выделить дочерний узел
  useEffect(() => {
    if (!pendingFocusId) return
    const nd = posAll[pendingFocusId]
    if (!nd) return
    setSelectedId(pendingFocusId)
    centerOn(nd)
    setPendingFocusId(null)
  }, [pendingFocusId, posAll, centerOn])

  const selectNode = useCallback((nd) => {
    if (!nd) return
    setSelectedId(nd.id)
    setCopied(false)
    if (nd.kind === 'module' && nd.node) {
      if (!expanded.has(nd.id)) toggleExpand(nd.id)
      requestSummary(nd.node.id)
      requestDescriptions(nd.node.id)
    } else if (nd.node) {
      const gn = nd.node
      if (nd.kind === 'class' && (childrenByParent.get(nd.id) || []).length && !expanded.has(nd.id)) {
        toggleExpand(nd.id)
      }
      const modId = moduleAncestorId(graphNodeById, gn)
      if (modId) requestDescriptions(modId)
    }
  }, [expanded, toggleExpand, requestSummary, requestDescriptions, childrenByParent, graphNodeById])

  const serviceFilterVisible = (nd) => {
    if (!serviceFilter || !layout) return true
    const svcId = `svc:${serviceFilter}`
    return nd.id === '__center__' || nd.id === svcId
      || (nd.kind === 'group' && nd.id.startsWith(`${svcId}|`))
      || (nd.kind === 'module' && nd.service === serviceFilter)
      || (nd.parentId && posAll[nd.parentId] && ((posAll[nd.parentId].service === serviceFilter) || posAll[nd.parentId].id.startsWith(`${svcId}|`) || posAll[nd.parentId].id === svcId))
  }

  // Цепочка «путь прокачки»: selected (или его родитель) -> ... -> килстоун
  const chainSet = useMemo(() => {
    if (!selectedNow || !layout) return null
    const childOf = {}
    for (const e of layout.edges) {
      if (!e.kind) childOf[e.to] = e.from
    }
    const set = new Set()
    let cur = selectedNow.id
    let guard = 0
    while (cur && guard++ < 20) {
      set.add(cur)
      const nd = posAll[cur]
      if (nd && nd.parentId && !set.has(nd.parentId)) {
        cur = nd.parentId
        continue
      }
      cur = childOf[cur]
    }
    return set
  }, [selectedNow, layout, posAll])

  // Связи выбранного узла (import/call) с дедупом и человеческими подписями
  const conns = useMemo(() => {
    if (!selectedNow) return null
    const gid = selectedNow.kind === 'module' ? selectedNow.node?.id : selectedNow.node?.id
    if (!gid) return null
    const out = []
    const inc = []
    for (const e of graph?.edges || []) {
      if (e.kind === 'http') continue
      if (e.from === gid && e.to !== gid) out.push({ other: e.to, kind: e.kind })
      else if (e.to === gid && e.from !== gid) inc.push({ other: e.from, kind: e.kind })
    }
    const labelOf = (nid) => {
      const nn = graphNodeById[nid]
      if (!nn) return nid
      if (nn.kind === 'module') return (nameMode === 'human' && nn.human_name) || nn.name || nid
      return nn.name || nid
    }
    const collect = (arr) => {
      const m = new Map()
      for (const e of arr) {
        const cur = m.get(e.other) || { id: e.other, kinds: new Set(), count: 0 }
        cur.kinds.add(e.kind)
        cur.count++
        m.set(e.other, cur)
      }
      return [...m.values()].map((c) => ({
        id: c.id,
        kinds: [...c.kinds],
        count: c.count,
        kindLabel: [...c.kinds].map(edgeKindLabel).join(' · '),
        label: labelOf(c.id),
      })).sort((a, b) => a.label.localeCompare(b.label, 'ru'))
    }
    const outList = collect(out)
    const incList = collect(inc)
    return {
      out: outList.slice(0, 10), inc: incList.slice(0, 10),
      outTotal: outList.length, incTotal: incList.length,
    }
  }, [selectedNow, graph, graphNodeById, nameMode])

  // HTTP-связи выбранного сервиса
  const httpConns = useMemo(() => {
    if (!selectedNow || selectedNow.kind !== 'service') return null
    const sid = selectedNow.id
    const out = []
    const inc = []
    for (const e of graph?.edges || []) {
      if (e.kind !== 'http') continue
      if (e.from === sid) out.push({ id: e.to, via: e.via || 'HTTP', label: graphNodeById[e.to]?.name || e.to })
      else if (e.to === sid) inc.push({ id: e.from, via: e.via || 'HTTP', label: graphNodeById[e.from]?.name || e.from })
    }
    return { out, inc }
  }, [selectedNow, graph, graphNodeById])

  // Связи выбранного узла, отрисованные дугами на графе (модуль → модуль)
  const relationEdges = useMemo(() => {
    if (!selectedNow || !layout) return []
    const gid = selectedNow.node?.id
    if (!gid) return []
    const selMod = graphNodeById[gid]?.kind === 'module' ? gid : moduleAncestorId(graphNodeById, graphNodeById[gid])
    if (!selMod) return []
    const seen = new Set()
    const out = []
    for (const e of graph?.edges || []) {
      if (e.kind === 'http' || e.from === e.to) continue
      if (e.from !== gid && e.to !== gid) continue
      const otherId = e.from === gid ? e.to : e.from
      const otherNode = graphNodeById[otherId]
      if (!otherNode) continue
      const otherMod = otherNode.kind === 'module' ? otherId : moduleAncestorId(graphNodeById, otherNode)
      if (!otherMod || otherMod === selMod) continue
      const a = layoutNodeById[selMod]
      const b = layoutNodeById[otherMod]
      if (!a || !b) continue
      const dir = e.from === gid ? 'out' : 'in'
      const key = `${dir}:${otherMod}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ id: key, from: e.from === gid ? selMod : otherMod, to: e.from === gid ? otherMod : selMod, dir, kind: e.kind })
    }
    return out
  }, [selectedNow, layout, graph, graphNodeById, layoutNodeById])

  const relatedNodeIds = useMemo(() => {
    const s = new Set()
    for (const r of relationEdges) { s.add(r.from); s.add(r.to) }
    for (const c of conns?.out || []) s.add(c.id)
    for (const c of conns?.inc || []) s.add(c.id)
    for (const c of httpConns?.out || []) s.add(c.id)
    for (const c of httpConns?.inc || []) s.add(c.id)
    return s
  }, [relationEdges, conns, httpConns])

  // ResizeObserver — панель меняет размеры постоянно
  useEffect(() => {
    const el = containerRef.current
    if (!el) return undefined
    const update = () => {
      const rect = el.getBoundingClientRect()
      setSize({ width: Math.round(rect.width), height: Math.round(rect.height) })
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const bounds = useMemo(() => {
    if (!layout) return null
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const nd of layout.nodes) {
      if (serviceFilter) {
        const svcId = `svc:${serviceFilter}`
        const inFilter = nd.id === '__center__' || nd.id === svcId
          || (nd.kind === 'group' && nd.id.startsWith(`${svcId}|`))
          || (nd.kind === 'module' && nd.service === serviceFilter)
        if (!inFilter) continue
      }
      minX = Math.min(minX, nd.x); maxX = Math.max(maxX, nd.x)
      minY = Math.min(minY, nd.y); maxY = Math.max(maxY, nd.y)
    }
    if (!Number.isFinite(minX)) return null
    return { minX, minY, maxX, maxY }
  }, [layout, serviceFilter])

  const fitView = useCallback(() => {
    if (!bounds || size.width <= 0 || size.height <= 0) return
    const pad = 60
    const w = bounds.maxX - bounds.minX || 1
    const h = bounds.maxY - bounds.minY || 1
    const k = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.min((size.width - pad * 2) / w, (size.height - pad * 2) / h)))
    const cx = (bounds.minX + bounds.maxX) / 2
    const cy = (bounds.minY + bounds.maxY) / 2
    setView({ x: size.width / 2 - cx * k, y: size.height / 2 - cy * k, k })
  }, [bounds, size])

  const centered = useRef(false)
  useEffect(() => {
    if (!centered.current && size.width > 0 && size.height > 0 && bounds) {
      centered.current = true
      fitView()
    }
  }, [size, bounds, fitView])

  // смена фильтра сервиса — вписать выбранную ветку в экран
  const filterRef = useRef(serviceFilter)
  useEffect(() => {
    if (filterRef.current === serviceFilter) return
    filterRef.current = serviceFilter
    if (centered.current) fitView()
  }, [serviceFilter, fitView])

  // wheel — нативным listener'ом с passive:false
  useEffect(() => {
    const el = containerRef.current
    if (!el) return undefined
    const onWheelNative = (e) => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
      const rect = el.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      setView((v) => {
        const k = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, v.k * factor))
        const nx = mx - ((mx - v.x) * k) / v.k
        const ny = my - ((my - v.y) * k) / v.k
        if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(k)) return v
        return { x: nx, y: ny, k }
      })
    }
    el.addEventListener('wheel', onWheelNative, { passive: false })
    return () => el.removeEventListener('wheel', onWheelNative)
  }, [])

  const onMouseDown = useCallback((e) => {
    if (e.target.closest && e.target.closest('button, input, select, textarea')) return
    moved.current = false
    drag.current = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y }
  }, [view])

  const onMouseMove = useCallback((e) => {
    const d = drag.current
    if (!d) return
    const dx = e.clientX - d.sx
    const dy = e.clientY - d.sy
    if (Math.abs(dx) + Math.abs(dy) > 3) moved.current = true
    setView((v) => ({ ...v, x: d.vx + dx, y: d.vy + dy }))
  }, [])

  const onMouseUp = useCallback(() => { drag.current = null }, [])

  useEffect(() => {
    const up = () => { drag.current = null }
    window.addEventListener('mouseup', up)
    return () => window.removeEventListener('mouseup', up)
  }, [])

  if (!layout) return null
  if (!colors) {
    return jsxs('div', {
      ref: containerRef,
      className: 'flex h-full w-full items-center justify-center',
      children: [jsx(GlyphSpinner, {})],
    })
  }

  const pos = posAll
  const nodeById = {}
  for (const nd of layout.nodes) if (nd.node) nodeById[nd.id] = nd.node
  for (const on of orbitNodes) nodeById[on.id] = on.node

  const query = search.trim().toLowerCase()
  const matchesQuery = (nd) => !query || !nd
    || `${nd.label || ''} ${nd.fullKey || ''} ${nd.node?.name || ''} ${nd.node?.path || ''} ${nd.node?.human_name || ''} ${nd.node?.id || ''}`.toLowerCase().includes(query)
  const nodeVisible = (nd) => serviceFilterVisible(nd)

  const allRenderNodes = [...layout.nodes, ...orbitNodes].filter(nodeVisible)
  const allRenderEdges = [...layout.edges, ...orbitEdges].filter((e) => {
    if (!posAll[e.from] || !posAll[e.to]) return false
    if (!serviceFilter) return true
    return nodeVisible(posAll[e.from]) && nodeVisible(posAll[e.to])
  })

  const hoverNode = hover ? nodeById[hover.id] || null : null
  const docLine = (nd) => {
    if (!nd) return ''
    const d = nd.docstring
    if (!d) return ''
    const first = d.split('\n').find((l) => l.trim())
    return first ? first.slice(0, 160) : ''
  }

  const nodeOpacity = (nd) => {
    const q = matchesQuery(nd) ? 1 : 0.15
    const c = chainSet && !chainSet.has(nd.id) && !relatedNodeIds.has(nd.id) ? 0.28 : 1
    return q * c
  }
  const edgeActive = (e) => !chainSet
    || (chainSet.has(e.from) && chainSet.has(e.to))
    || (e.kind === 'http' && (chainSet.has(e.from) || chainSet.has(e.to)))
    || (selectedNow && (e.from === selectedNow.id || e.to === selectedNow.id))

  const moduleLabel = (nd) => {
    const m = nd.node
    if (!m) return nd.label
    if (nameMode === 'code') return m.id.split(':').slice(1).join(':')
    return m.human_name || nd.human || shortModuleName(m.id.split(':').slice(1).join('.'))
  }
  const labelText = (nd) => {
    if (nd.kind === 'center' || nd.kind === 'service') return nd.label
    if (nd.kind === 'group') return nd.count > 1 ? `${nd.label} ${nd.count}` : nd.label
    if (nd.kind === 'module') return moduleLabel(nd)
    return nd.parentId ? nd.label : (nd.label || '')
  }
  const labelAnchor = (nd) => {
    if (nd.kind === 'center' || nd.kind === 'service' || nd.kind === 'group') return 'middle'
    return nd.x >= 0 ? 'start' : 'end'
  }
  const labelPos = (nd) => {
    if (nd.kind === 'center' || nd.kind === 'service') {
      return { x: nd.x, y: nd.y + nd.r + (labelFont(nd) + 3) / view.k }
    }
    if (nd.kind === 'group') {
      return { x: nd.x, y: nd.y - nd.r - 6 / view.k }
    }
    const off = nd.r + 6 / Math.max(view.k, 0.05)
    return { x: nd.x + (nd.x >= 0 ? off : -off), y: nd.y }
  }
  const labelFont = (nd) => {
    if (nd.kind === 'center') return CENTER_LABEL_PX
    if (nd.kind === 'service') return SERVICE_LABEL_PX
    if (nd.kind === 'group') return GROUP_LABEL_PX
    return LABEL_PX
  }
  const labelPreferred = (nd) => {
    if (hover?.id === nd.id || selectedNow?.id === nd.id) return true
    if (nd.kind === 'center' || nd.kind === 'service' || nd.kind === 'group') return true
    if (nd.parentId) return view.k > 0.85 || selectedNow?.parentId === nd.parentId
    const badge = nd.badge || nd.node?.role_badge
    if (badge === 'api' || badge === 'core') return view.k > LOD_NEAR
    return view.k >= LOD_FAR
  }
  const labelPriority = (nd) => {
    if (selectedNow?.id === nd.id) return 100
    if (hover?.id === nd.id) return 95
    if (nd.kind === 'center') return 90
    if (nd.kind === 'service') return 85
    if (nd.kind === 'group') return 70
    if (nd.parentId) {
      if (selectedNow?.parentId === nd.parentId) return 66
      return expanded.has(nd.parentId) ? 55 : 25
    }
    const badge = nd.badge || nd.node?.role_badge
    if (badge === 'api' || badge === 'core') return 60
    return 40
  }
  // жадное скрытие пересекающихся подписей (в экранных координатах)
  const labelVisibleSet = (() => {
    const cands = []
    for (const nd of allRenderNodes) {
      if (!labelPreferred(nd)) continue
      const text = String(labelText(nd) || '')
      if (!text) continue
      const fs = labelFont(nd)
      const anchor = labelAnchor(nd)
      const p = labelPos(nd)
      const sx = p.x * view.k
      const sy = p.y * view.k
      const w = Math.max(18, text.length * fs * 0.56)
      const h = fs * 1.25
      const x1 = anchor === 'middle' ? sx - w / 2 : anchor === 'end' ? sx - w : sx
      cands.push({ id: nd.id, x1, y1: sy - h / 2, x2: x1 + w, y2: sy + h / 2, prio: labelPriority(nd) })
    }
    cands.sort((a, b) => b.prio - a.prio)
    const accepted = []
    const visible = new Set()
    for (const c of cands) {
      const forced = c.prio >= 85
      const hit = accepted.some((a) => !(c.x2 + 3 < a.x1 || c.x1 - 3 > a.x2 || c.y2 + 2 < a.y1 || c.y1 - 2 > a.y2))
      if (hit && !forced) continue
      accepted.push(c)
      visible.add(c.id)
    }
    return visible
  })()

  const moduleLabelVisible = (nd) => labelVisibleSet.has(nd.id)

  const selNd = selectedNow
  const selNode = selNd?.node || null
  const selSummary = selNode ? summaries[selNode.id] : null
  const selGroupModules = selNd?.kind === 'group'
    ? layout.nodes.filter((n) => n.kind === 'module' && n.groupId === selNd.id)
    : null
  const selServiceModules = selNd?.kind === 'service'
    ? layout.nodes.filter((n) => n.kind === 'module' && n.service === selNd.label)
    : null
  const selModulePath = (() => {
    if (!selNode) return ''
    const modId = moduleAncestorId(graphNodeById, selNode)
    return modId ? graphNodeById[modId]?.path || '' : (selNode.path || '')
  })()
  const selDescBusy = (() => {
    if (!selNode) return false
    const modId = moduleAncestorId(graphNodeById, selNode)
    return !!(modId && descBusy[modId])
  })()

  const hoverTitle = (() => {
    if (!hover) return ''
    const nd = pos[hover.id]
    const gn = nodeById[hover.id]
    if (!nd) return hover.id
    if (nd.kind === 'module' && gn) {
      return nameMode === 'human' && gn.human_name ? gn.human_name : moduleLabel(nd)
    }
    if (nd.kind === 'group') return nd.label
    return nd.label || hover.id
  })()

  return jsxs('div', {
    ref: containerRef,
    className: 'relative h-full w-full overflow-hidden',
    onMouseDown,
    onMouseMove,
    onMouseUp,
    onMouseLeave: onMouseUp,
    onDoubleClick: fitView,
    children: [
      jsxs('svg', {
        ref: svgRef,
        width: size.width || 1,
        height: size.height || 1,
        style: { cursor: drag.current ? 'grabbing' : 'grab', display: 'block' },
        onClick: (e) => {
          if (!moved.current && e.target === svgRef.current) { setSelectedId(null); setCopied(false) }
        },
        children: [
          jsxs('defs', {
            children: [
              jsxs('filter', { id: 'st-glow', x: '-80%', y: '-80%', width: '260%', height: '260%', children: [
                jsx('feGaussianBlur', { stdDeviation: 3.2, result: 'blur' }),
                jsxs('feMerge', { children: [
                  jsx('feMergeNode', { in: 'blur' }),
                  jsx('feMergeNode', { in: 'SourceGraphic' }),
                ] }),
              ] }),
              jsxs('radialGradient', { id: 'st-center', children: [
                jsx('stop', { offset: '0%', stopColor: hexToRgba(colors.accent, 0.9) }),
                jsx('stop', { offset: '70%', stopColor: hexToRgba(colors.accent, 0.35) }),
                jsx('stop', { offset: '100%', stopColor: hexToRgba(colors.accent, 0.05) }),
              ] }),
              jsx('marker', {
                id: 'st-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5,
                markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
                children: jsx('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: colors.accent }),
              }),
            ],
          }),
          jsx('g', {
            transform: `translate(${view.x}, ${view.y}) scale(${view.k})`,
            children: [
              // тропы (сначала, под узлами)
              ...allRenderEdges.map((e) => {
                const a = pos[e.from]
                const b = pos[e.to]
                if (!a || !b) return null
                const isHover = hover && (hover.id === e.from || hover.id === e.to)
                const isHttp = e.kind === 'http'
                const active = edgeActive(e)
                const midX = (a.x + b.x) / 2
                const midY = (a.y + b.y) / 2
                const nx = -(b.y - a.y)
                const ny = b.x - a.x
                const len = Math.hypot(nx, ny) || 1
                const bend = isHttp ? 110 : e.weight >= 2 ? 14 : 8
                const cx2 = midX + (nx / len) * bend
                const cy2 = midY + (ny / len) * bend
                const path = jsx('path', {
                  d: `M ${a.x} ${a.y} Q ${cx2} ${cy2} ${b.x} ${b.y}`,
                  fill: 'none',
                  stroke: (isHover || (chainSet && active)) ? colors.accent : hexToRgba(colors.accent, isHttp ? 0.65 : e.weight >= 2 ? 0.5 : 0.22),
                  strokeDasharray: isHttp ? '7 5' : undefined,
                  opacity: (query && !(matchesQuery(pos[e.from]) && matchesQuery(pos[e.to]))) ? 0.1
                    : chainSet ? (active ? 1 : 0.07) : 1,
                  strokeWidth: (isHttp ? 1.9 : e.weight >= 2 ? 2.4 : e.weight >= 1 ? 1.3 : 0.8) / Math.max(1, Math.sqrt(view.k)),
                  filter: isHover || isHttp || (chainSet && active) ? 'url(#st-glow)' : undefined,
                  style: { transition: 'opacity 200ms' },
                }, `${e.from}>${e.to}>${e.kind || ''}`)
                if (!isHttp) return path
                const lx = 0.25 * a.x + 0.5 * cx2 + 0.25 * b.x
                const ly = 0.25 * a.y + 0.5 * cy2 + 0.25 * b.y
                return jsxs('g', {
                  children: [
                    path,
                    jsx('text', {
                      x: lx, y: ly, textAnchor: 'middle',
                      fill: colors.accent,
                      fontSize: 10 / Math.max(0.3, view.k),
                      fontWeight: 600,
                      opacity: (chainSet && !active) ? 0.07 : 1,
                      style: { pointerEvents: 'none', userSelect: 'none', transition: 'opacity 200ms' },
                      children: 'HTTP',
                    }, 'http-label'),
                  ],
                }, `http-${e.from}-${e.to}`)
              }),
              // связи выбранного узла (дуги import/call между модулями)
              ...relationEdges.map((r) => {
                const a = pos[r.from]
                const b = pos[r.to]
                if (!a || !b) return null
                const midX = (a.x + b.x) / 2
                const midY = (a.y + b.y) / 2
                const nx = -(b.y - a.y)
                const ny = b.x - a.x
                const len = Math.hypot(nx, ny) || 1
                const bend = 34
                const cx2 = midX + (nx / len) * bend
                const cy2 = midY + (ny / len) * bend
                return jsx('path', {
                  d: `M ${a.x} ${a.y} Q ${cx2} ${cy2} ${b.x} ${b.y}`,
                  fill: 'none',
                  stroke: colors.accent,
                  strokeWidth: 1.7 / Math.max(0.25, view.k),
                  opacity: query ? 0.25 : 0.9,
                  markerEnd: 'url(#st-arrow)',
                  style: { pointerEvents: 'none', transition: 'opacity 200ms' },
                }, `rel-${r.id}`)
              }),
              // узлы
              ...allRenderNodes.map((nd) => {
                const isHover = hover && hover.id === nd.id
                const isSelected = selectedNow?.id === nd.id
                const canExpand = (childrenByParent.get(nd.id) || []).length > 0
                const badge = nd.badge || nd.node?.role_badge
                const op = nodeOpacity(nd)
                const isRelated = relatedNodeIds.has(nd.id)
                let fill
                let stroke
                if (nd.kind === 'center') {
                  fill = 'url(#st-center)'
                  stroke = isHover || isSelected ? colors.accent : hexToRgba(colors.accent, 0.9)
                } else if (nd.kind === 'service') {
                  fill = hexToRgba(colors.accent, 0.5)
                  stroke = isHover || isSelected ? colors.accent : hexToRgba(colors.accent, 0.9)
                } else if (nd.kind === 'group') {
                  fill = hexToRgba(colors.accent, 0.4)
                  stroke = isHover || isSelected ? colors.accent : hexToRgba(colors.accent, 0.7)
                } else if (badge === 'api') {
                  fill = hexToRgba(colors.accent, 0.55)
                  stroke = isHover || isSelected ? colors.accent : hexToRgba(colors.accent, 0.95)
                } else if (badge === 'core') {
                  fill = hexToRgba(CORE_COLOR, 0.5)
                  stroke = isHover || isSelected ? CORE_COLOR : hexToRgba(CORE_COLOR, 0.85)
                } else {
                  fill = hexToRgba(colors.accent, 0.45)
                  stroke = isHover || isSelected ? colors.accent : hexToRgba(colors.accent, 0.75)
                }
                const txt = labelText(nd)
                const anchor = labelAnchor(nd)
                const lp = labelPos(nd)
                const fs = labelFont(nd)
                const labelColor = (nd.kind === 'module' && badge === 'api') ? colors.accent
                  : (nd.kind === 'module' && badge === 'core') ? CORE_COLOR
                    : (nd.kind === 'center') ? colors.accent
                      : (nd.kind === 'service') ? colors.text
                        : colors.textDim
                return jsxs('g', {
                  'data-node-id': nd.id,
                  'data-kind': nd.kind,
                  onClick: (ev) => {
                    ev.stopPropagation()
                    if (moved.current) return
                    selectNode(nd)
                    if (nd.kind !== 'module' && canExpand) toggleExpand(nd.id)
                  },
                  style: {
                    cursor: 'pointer',
                    opacity: op,
                    transition: 'opacity 200ms',
                  },
                  children: [
                    jsx('circle', { cx: nd.x, cy: nd.y, r: Math.max(9, nd.r + 5), fill: 'transparent' }, 'hit'),
                    nd.kind === 'module' && badge === 'api'
                      ? jsx('circle', { cx: nd.x, cy: nd.y, r: nd.r + 3.6, fill: 'none', stroke: hexToRgba(colors.accent, 0.8), strokeWidth: 0.9 }, 'api-ring')
                      : null,
                    nd.kind === 'module' && badge === 'core'
                      ? jsx('circle', { cx: nd.x, cy: nd.y, r: nd.r + 2.8, fill: 'none', stroke: hexToRgba(CORE_COLOR, 0.5), strokeWidth: 0.8 }, 'core-ring')
                      : null,
                    expanded.has(nd.id)
                      ? jsx('circle', { cx: nd.x, cy: nd.y, r: nd.r + 7, fill: 'none', stroke: colors.accent, strokeWidth: 0.8, strokeDasharray: '2 3' }, 'exp')
                      : null,
                    isRelated && !isSelected
                      ? jsx('circle', { cx: nd.x, cy: nd.y, r: nd.r + 4.2, fill: 'none', stroke: hexToRgba(colors.accent, 0.55), strokeWidth: 0.8 }, 'rel-ring')
                      : null,
                    isSelected
                      ? jsx('circle', { cx: nd.x, cy: nd.y, r: nd.r + 5.5, fill: 'none', stroke: colors.accent, strokeWidth: 1.4, filter: 'url(#st-glow)' }, 'sel')
                      : null,
                    nd.kind === 'service' || nd.kind === 'center'
                      ? jsx('circle', { cx: nd.x, cy: nd.y, r: nd.r + 4, fill: 'none', stroke: hexToRgba(colors.accent, 0.35), strokeWidth: 1 }, 'ring')
                      : null,
                    jsx('circle', {
                      cx: nd.x, cy: nd.y, r: nd.r,
                      fill, stroke,
                      strokeWidth: isHover || isSelected ? 2 : nd.kind === 'center' ? 1.6 : 1.1,
                      filter: nd.kind === 'module'
                        ? (badge === 'api' || badge === 'core' || isSelected ? 'url(#st-glow)' : undefined)
                        : 'url(#st-glow)',
                      onMouseEnter: (ev) => {
                        const rect = svgRef.current?.getBoundingClientRect()
                        setHover({ id: nd.id, cx: ev.clientX - (rect?.left || 0), cy: ev.clientY - (rect?.top || 0) })
                      },
                      onMouseLeave: () => setHover(null),
                    }, 'body'),
                    // подписи
                    labelVisibleSet.has(nd.id) ? jsx('text', {
                      x: lp.x, y: lp.y,
                      textAnchor: anchor,
                      dominantBaseline: nd.kind === 'center' || nd.kind === 'service' ? 'hanging' : 'auto',
                      fill: labelColor,
                      fontSize: fs / view.k,
                      fontWeight: nd.kind === 'center' || nd.kind === 'service' ? 600 : 500,
                      stroke: colors.bg,
                      strokeWidth: 3.2 / view.k,
                      strokeLinejoin: 'round',
                      paintOrder: 'stroke',
                      style: { pointerEvents: 'none', userSelect: 'none', transition: 'opacity 220ms' },
                      children: txt,
                    }, 'label') : null,
                  ].filter(Boolean),
                }, nd.id)
              }),
            ],
          }),
        ],
      }),
      // тултип
      hover && (!selNd || hover.id !== selNd.id)
        ? jsxs('div', {
            className: 'pointer-events-none absolute z-10 max-w-72 rounded-md border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) px-2.5 py-1.5 text-xs shadow-lg',
            style: { left: Math.max(8, Math.min(hover.cx + 14, (size.width || 300) - 260)), top: Math.max(hover.cy - 10, 8) },
            children: [
              jsx('div', { className: 'font-medium text-foreground', children: hoverTitle }),
              hoverNode
                ? jsxs('div', { className: 'mt-0.5 text-(--ui-text-tertiary)', children: [
                    hoverNode.kind === 'module' && hoverNode.human_name && nameMode === 'human'
                      ? jsx('div', { className: 'truncate font-mono text-[0.625rem] opacity-70', children: hoverNode.id })
                      : null,
                    hoverNode.path ? jsx('div', { className: 'truncate font-mono text-[0.625rem]', children: hoverNode.path }) : null,
                    hoverNode.signature ? jsx('div', { className: 'mt-0.5 truncate font-mono text-[0.625rem]', children: hoverNode.signature }) : null,
                    descriptions[hover.id] || hoverNode?.description
                      ? jsx('div', { className: 'mt-1', children: descriptions[hover.id] || hoverNode.description })
                      : docLine(hoverNode)
                        ? jsx('div', { className: 'mt-1', children: docLine(hoverNode) })
                        : null,
                    jsx('div', { className: 'mt-1 text-(--ui-text-quaternary)', children: hoverNode.kind === 'module' ? 'клик — карточка и функции' : 'клик — карточка узла' }),
                  ] })
                : jsxs('div', { className: 'mt-0.5 text-(--ui-text-tertiary)', children: [
                    pos[hover.id]?.kind === 'group' ? jsx('div', { className: 'font-mono text-[0.625rem]', children: pos[hover.id].fullKey || pos[hover.id].label }) : null,
                    pos[hover.id]?.kind === 'group' ? jsx('div', { className: 'mt-0.5', children: `${pos[hover.id].count || 0} модулей` }) : null,
                    pos[hover.id]?.kind === 'center' ? jsx('div', { className: 'mt-0.5', children: `${graph.meta?.stats?.nodes || 0} узлов · ${graph.meta?.stats?.edges || 0} связей` }) : null,
                    jsx('div', { className: 'mt-1 text-(--ui-text-quaternary)', children: 'клик — карточка узла' }),
                  ] }),
            ],
          })
        : null,
      // карточка выделенного узла (справа, дерево не перекрывает)
      selNd ? jsx(NodeCard, {
        nd: selNd, gNode: selNode, graph, summary: selSummary, descriptions,
        conns, httpConns, groupModules: selGroupModules, serviceModules: selServiceModules,
        modulePath: selModulePath, descBusy: selDescBusy, nameMode, colors,
        onFocusNode: focusNode, onClose: () => { setSelectedId(null); setCopied(false) },
        onCopy: async (text) => {
          try {
            await navigator.clipboard.writeText(text || '')
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          } catch { /* clipboard недоступен */ }
        },
        copied,
      }) : null,
      // кнопки
      jsxs('div', { className: 'absolute right-2 top-2 flex gap-1', style: selNd ? { top: 'auto', bottom: 8 } : undefined, children: [
        jsx(Button, { size: 'icon-xs', variant: 'ghost', onClick: fitView, title: 'Вписать дерево в экран', children: jsx(Codicon, { name: 'screen-full' }) }),
      ] }),
    ],
  })
}


// Локальный error boundary: если дерево упадёт, панель покажет текст ошибки,
// а не опустеет целиком.
class TreeErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  render() {
    if (this.state.error) {
      return jsxs('div', {
        className: 'flex h-full flex-col items-center justify-center gap-2 p-4 text-center',
        children: [
          jsx('div', { className: 'text-sm font-medium', children: 'Дерево не смогло отрисоваться' }),
          jsx('div', {
            className: 'max-w-full break-words text-xs text-(--ui-text-tertiary)',
            children: String(this.state.error?.message || this.state.error),
          }),
        ],
      })
    }
    return this.props.children
  }
}

// ---------------------------------------------------------------- pane

function SkillTreePane() {
  return jsx(TreeErrorBoundary, { children: jsx(SkillTreePaneInner, {}) })
}

function SkillTreePaneInner() {
  const t = usePluginI18n(ID)
  const [repo, setRepo] = useState(() => {
    try { return localStorage.getItem('skill-tree:repo') || DEFAULT_REPO } catch { return DEFAULT_REPO }
  })
  const [repoInput, setRepoInput] = useState(repo)
  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: [ID, 'graph', repo],
    queryFn: () => ctxRest(repo),
    enabled: !!repo,
    staleTime: 60_000,
    retry: 1,
  })
  const [search, setSearch] = useState('')
  const [serviceFilter, setServiceFilter] = useState(null)
  const containerRef = useRef(null)
  const colors = useThemeColors(containerRef)

  // v11: режим имён — «Понятные имена» / «Код»
  const [nameMode, setNameMode] = useState(() => {
    try { return localStorage.getItem('skill-tree:nameMode') || 'human' } catch { return 'human' }
  })
  const saveNameMode = (v) => {
    setNameMode(v)
    try { localStorage.setItem('skill-tree:nameMode', v) } catch { /* noop */ }
  }

  const { data: modelsData } = useQuery({
    queryKey: [ID, 'models'],
    queryFn: () => ctxModels(),
    staleTime: 300_000,
    retry: 2,
    retryDelay: 2000,
  })
  const [llmSel, setLlmSel] = useState(() => {
    try { return JSON.parse(localStorage.getItem('skill-tree:llm') || 'null') } catch { return null }
  })
  const providers = modelsData?.providers || []
  // По умолчанию берём модель, активную в текущем чате Hermes: config-default
  // может быть недоступен (таймауты), а пользователь уже выбрал рабочую модель.
  let sessionModel = ''
  try { sessionModel = host.state?.model?.get?.() || '' } catch { sessionModel = '' }
  const sessionRow = providers.find((p) => (p.models || []).includes(sessionModel))
  const defaultProvider = sessionRow?.id || modelsData?.current?.provider || providers[0]?.id || ''
  const effProvider = llmSel?.provider || defaultProvider
  const effProviderRow = providers.find((p) => p.id === effProvider)
  const defaultModel = (sessionRow && effProvider === sessionRow.id)
    ? sessionModel
    : (modelsData?.current?.model || effProviderRow?.models?.[0] || '')
  const effModel = llmSel?.model || defaultModel
  const llm = { provider: effProvider || null, model: effModel || null }
  const saveLlmSel = (next) => {
    setLlmSel(next)
    try { localStorage.setItem('skill-tree:llm', JSON.stringify(next)) } catch { /* noop */ }
  }
  const onProviderChange = (provId) => {
    const row = providers.find((p) => p.id === provId)
    saveLlmSel({ provider: provId, model: row?.models?.[0] || '' })
  }
  const [trustWarning, setTrustWarning] = useState(null)

  // v11: авто-догенерация human_name: цикл батчей, пока missing>0 и есть прогресс
  const [namesBusy, setNamesBusy] = useState(false)
  const [namesError, setNamesError] = useState(null)
  const namesBusyRef = useRef(false)
  const namesAutoDone = useRef(new Set())
  const runNames = useCallback(async () => {
    if (namesBusyRef.current) return
    namesBusyRef.current = true
    setNamesBusy(true)
    setNamesError(null)
    let errMsg = null
    try {
      for (let step = 0; step < 12; step++) {
        const res = await ctxNames(repo, llm, 120)
        if (res?.trust_warning) setTrustWarning(res.trust_warning)
        if (res?.names) {
          queryClient.setQueryData([ID, 'graph', repo], (prev) => {
            if (!prev?.nodes) return prev
            const nodes = prev.nodes.map((nd) => {
              const nm = res.names[nd.id]
              return nm ? { ...nd, human_name: nm.human_name, role_badge: nm.role_badge } : nd
            })
            return {
              ...prev,
              nodes,
              meta: {
                ...prev.meta,
                names: {
                  ...(prev.meta?.names || {}),
                  missing: res.missing ?? prev.meta?.names?.missing ?? 0,
                },
              },
            }
          })
        }
        const missing = res?.missing ?? 0
        const generated = res?.generated ?? 0
        if (!res?.names || missing <= 0 || generated <= 0) {
          if (missing > 0 && generated <= 0) {
            errMsg = 'ИИ не вернул имена — проверьте провайдера/модель и ключ'
          }
          break
        }
      }
    } catch (err) {
      errMsg = String(err?.message || err)
    } finally {
      namesBusyRef.current = false
      setNamesBusy(false)
    }
    if (errMsg) setNamesError(errMsg)
  }, [repo, llm.provider, llm.model])

  useEffect(() => {
    const missing = data?.meta?.names?.missing
    if (!missing || missing <= 0 || namesBusy) return
    const key = `${repo}|${llm.provider}|${llm.model}`
    if (namesAutoDone.current.has(key)) return
    namesAutoDone.current.add(key)
    runNames()
  }, [data?.meta?.names?.missing, repo, llm.provider, llm.model, namesBusy, runNames])

  // t9 — живое обновление: дешёвый отпечаток репо каждые 5с; смена → refetch графа.
  const { data: watch } = useQuery({
    queryKey: [ID, 'watch', repo],
    queryFn: () => ctxWatch(repo),
    refetchInterval: 5000,
    enabled: !!repo,
    retry: false,
  })
  const graphKey = data?.meta?.key
  useEffect(() => {
    if (watch?.key && graphKey && watch.key !== graphKey) refetch()
  }, [watch?.key, graphKey, refetch])
  useEffect(() => {
    if (!ctxSocket) return undefined
    let stop = null
    try {
      stop = ctxSocket('/events', (frame) => {
        if (frame && frame.type === 'graph_changed') refetch()
      })
    } catch { /* сокет недоступен — остаётся polling */ }
    return () => { try { if (typeof stop === 'function') stop() } catch { /* noop */ } }
  }, [refetch, repo])

  const commitRepo = useCallback((raw) => {
    const clean = String(raw || '').trim()
    if (!clean) return
    if (clean !== repo) setRepo(clean)
    try { localStorage.setItem('skill-tree:repo', clean) } catch { /* noop */ }
  }, [repo])

  // Кнопка обновления: полный force-рескан на бэкенде + сброс watch-ключа
  const [rescanning, setRescanning] = useState(false)
  const [rescanError, setRescanError] = useState(null)
  const rescan = useCallback(async () => {
    if (rescanning) return
    const target = repoInput.trim() || repo
    if (!target) {
      setRescanError('Укажите путь к репозиторию')
      return
    }
    if (repoInput.trim() && repoInput.trim() !== repo) commitRepo(repoInput)
    setRescanning(true)
    setRescanError(null)
    try {
      const fresh = await ctxRest(target, true)
      queryClient.setQueryData([ID, 'graph', target], fresh)
      queryClient.invalidateQueries({ queryKey: [ID, 'watch', target] })
    } catch (err) {
      setRescanError(String(err?.message || err))
    } finally {
      setRescanning(false)
    }
  }, [repo, repoInput, rescanning, commitRepo])

  const stats = data?.meta?.stats
  const namesInfo = data?.meta?.names
  const namesTotal = namesInfo?.total || 0
  const namesMissing = namesInfo?.missing || 0
  return jsxs('div', {
    ref: containerRef,
    className: 'flex h-full flex-col gap-2 p-3 text-sm',
    children: [
      jsxs('div', { className: 'flex items-center gap-2', children: [
        jsx(Codicon, { name: 'graph' }),
        jsx('div', { className: 'font-medium', children: t('paneTitle') }),
        jsx('div', { className: 'text-[0.625rem] uppercase tracking-wide text-(--ui-text-quaternary)', children: 'v11' }),
        jsx('div', { className: 'ml-auto flex items-center gap-1', children: [
          stats
            ? jsx('span', { className: 'text-[0.6875rem] text-(--ui-text-tertiary)', children: t('stats', stats.nodes, stats.edges) })
            : null,
          isFetching && !isLoading
            ? jsx(GlyphSpinner, {})
            : null,
          jsx(Button, {
            size: 'icon-xs', variant: 'ghost',
            onClick: rescan,
            disabled: rescanning,
            title: t('refresh'),
            children: rescanning ? jsx(GlyphSpinner, {}) : jsx(Codicon, { name: 'refresh' }),
          }),
        ] }),
      ] }),
      jsxs('div', { className: 'flex items-center gap-1', children: [
        jsx('input', {
          className: 'min-w-0 flex-1 rounded-md border border-(--ui-stroke-secondary) bg-transparent px-2 py-1 text-xs text-foreground outline-none focus:border-(--ui-accent)',
          value: repoInput,
          placeholder: 'Путь к репозиторию (Enter — открыть)',
          onChange: (e) => setRepoInput(e.target.value),
          onBlur: () => commitRepo(repoInput),
          onKeyDown: (e) => {
            if (e.key === 'Enter') { e.preventDefault(); commitRepo(repoInput); e.currentTarget.blur() }
            if (e.key === 'Escape') { setRepoInput(repo); e.currentTarget.blur() }
          },
          spellCheck: false,
        }),
      ] }),
      jsxs('div', { className: 'flex items-center gap-1', children: [
        jsxs('div', { className: 'relative min-w-0 flex-1', children: [
          jsx(Codicon, {
            name: 'search',
            className: 'pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-xs text-(--ui-text-tertiary)',
          }),
          jsx('input', {
            className: 'w-full rounded-md border border-(--ui-stroke-secondary) bg-transparent py-1 pl-7 pr-2 text-xs text-foreground outline-none focus:border-(--ui-accent)',
            placeholder: 'Поиск по функциям и модулям…',
            value: search,
            onChange: (e) => setSearch(e.target.value),
            spellCheck: false,
          }),
        ] }),
        jsxs('div', { className: 'flex shrink-0 overflow-hidden rounded-md border border-(--ui-stroke-secondary)', children: [
          jsx('button', {
            type: 'button',
            className: cn('px-2 py-1 text-[0.6875rem] transition-colors',
              nameMode === 'human' ? 'text-(--ui-accent)' : 'text-(--ui-text-tertiary) hover:text-foreground'),
            style: nameMode === 'human' ? { background: 'color-mix(in srgb, var(--ui-accent) 15%, transparent)' } : undefined,
            onClick: () => saveNameMode('human'),
            children: 'Понятные имена',
          }),
          jsx('button', {
            type: 'button',
            className: cn('px-2 py-1 text-[0.6875rem] transition-colors',
              nameMode === 'code' ? 'text-(--ui-accent)' : 'text-(--ui-text-tertiary) hover:text-foreground'),
            style: nameMode === 'code' ? { background: 'color-mix(in srgb, var(--ui-accent) 15%, transparent)' } : undefined,
            onClick: () => saveNameMode('code'),
            children: 'Код',
          }),
        ] }),
      ] }),
      // строка ИИ-генерации: провайдер + модель + прогресс имён
      jsxs('div', { className: 'flex flex-wrap items-center gap-1.5', children: [
        jsx('span', { className: 'text-[0.625rem] uppercase tracking-wide text-(--ui-text-quaternary)', children: 'ИИ:' }),
        jsxs('select', {
          className: 'w-40 shrink-0 rounded-md border border-(--ui-stroke-secondary) bg-transparent px-1.5 py-1 text-[0.6875rem] text-foreground outline-none focus:border-(--ui-accent)',
          value: effProvider,
          onChange: (e) => onProviderChange(e.target.value),
          title: 'Провайдер для генерации имён и саммари',
          children: [
            !effProvider ? jsx('option', { value: '', children: '—' }) : null,
            ...providers.map((p) => jsx('option', { value: p.id, children: p.label || p.id }, p.id)),
            effProvider && !providers.some((p) => p.id === effProvider)
              ? jsx('option', { value: effProvider, children: effProvider }) : null,
          ],
        }),
        jsxs('select', {
          className: 'w-80 shrink-0 rounded-md border border-(--ui-stroke-secondary) bg-transparent px-1.5 py-1 text-[0.6875rem] text-foreground outline-none focus:border-(--ui-accent)',
          value: effModel,
          onChange: (e) => saveLlmSel({ provider: effProvider, model: e.target.value }),
          title: 'Модель для генерации имён и саммари',
          children: [
            effModel && !(effProviderRow?.models || []).includes(effModel)
              ? jsx('option', { value: effModel, children: effModel }) : null,
            ...(effProviderRow?.models || []).map((m) => jsx('option', { value: m, children: m }, m)),
          ],
        }),
        namesTotal > 0
          ? jsxs('span', {
              className: 'ml-auto flex items-center gap-1 text-[0.6875rem] text-(--ui-text-tertiary)',
              title: 'Имена модулей: кэш LLM',
              children: [
                namesBusy
                  ? jsxs('span', { className: 'flex items-center gap-1', children: [jsx(GlyphSpinner, {}), jsx('span', { children: 'генерирую…' })] })
                  : jsx('span', { children: `Имена ${namesTotal - namesMissing}/${namesTotal}` }),
                namesMissing > 0 && !namesBusy
                  ? jsx('button', {
                      type: 'button',
                      className: 'rounded border border-(--ui-stroke-secondary) px-1.5 py-0.5 text-[0.625rem] text-(--ui-text-tertiary) hover:text-foreground',
                      onClick: () => { namesAutoDone.current.delete(`${repo}|${llm.provider}|${llm.model}`); runNames() },
                      children: 'догенерировать',
                    })
                  : null,
              ],
            })
          : null,
      ] }),
      (trustWarning || namesError || rescanError)
        ? jsxs('div', {
            className: 'flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[0.6875rem] text-amber-200',
            children: [
              jsx('div', { className: 'min-w-0 flex-1', children: trustWarning || namesError || rescanError }),
              jsx('button', {
                type: 'button',
                className: 'shrink-0 opacity-70 hover:opacity-100',
                onClick: () => { setTrustWarning(null); setNamesError(null); setRescanError(null) },
                children: jsx(Codicon, { name: 'close', className: 'text-xs' }),
              }),
            ],
          })
        : null,
      (data?.nodes || []).some((n) => n.kind === 'service')
        ? jsxs('div', { className: 'flex flex-wrap items-center gap-1', children: [
            jsx('button', {
              type: 'button',
              onClick: () => setServiceFilter(null),
              className: cn(
                'rounded-full border px-2 py-0.5 text-[0.6875rem] transition-colors',
                serviceFilter === null
                  ? 'border-(--ui-accent) text-(--ui-accent)'
                  : 'border-(--ui-stroke-secondary) text-(--ui-text-tertiary) hover:text-foreground',
              ),
              children: 'Все',
            }, 'chip-all'),
            ...(data.nodes.filter((n) => n.kind === 'service').map((s) =>
              jsx('button', {
                type: 'button',
                onClick: () => setServiceFilter(serviceFilter === s.name ? null : s.name),
                className: cn(
                  'rounded-full border px-2 py-0.5 text-[0.6875rem] transition-colors',
                  serviceFilter === s.name
                    ? 'border-(--ui-accent) text-(--ui-accent)'
                    : 'border-(--ui-stroke-secondary) text-(--ui-text-tertiary) hover:text-foreground',
                ),
                children: s.name,
              }, `chip-${s.name}`),
            )),
          ] })
        : null,
      jsxs('div', { className: 'relative min-h-0 flex-1 overflow-hidden rounded-md border border-(--ui-stroke-secondary)', children: [
        !repo
          ? jsx('div', { className: 'flex h-full items-center justify-center px-4 text-center text-xs text-(--ui-text-tertiary)', children: 'Укажите путь к репозиторию и нажмите Enter' })
          : isLoading
            ? jsxs('div', { className: 'flex h-full items-center justify-center', children: [jsx(GlyphSpinner, {})] })
            : error
              ? jsx(ErrorState, { title: t('errorTitle'), description: String(error?.message || error) })
              : !data || !data.nodes?.length
                ? jsx(EmptyState, { title: t('emptyTitle'), description: t('emptyMessage') })
                : jsx(TreeErrorBoundary, { children: jsx(SkillTreeSvg, { graph: data, colors, search, serviceFilter, repo, nameMode, llm, onTrustWarning: setTrustWarning }) }),
      ] }),
    ],
  })
}

// ctx.rest доступен только внутри register(ctx) — прокидываем через замыкание
let ctxRest = () => Promise.reject(new Error('ctx not ready'))
let ctxDescribe = () => Promise.reject(new Error('ctx not ready'))
let ctxDescriptions = () => Promise.reject(new Error('ctx not ready'))
let ctxWatch = () => Promise.reject(new Error('ctx not ready'))
let ctxModels = () => Promise.reject(new Error('ctx not ready'))
let ctxNames = () => Promise.reject(new Error('ctx not ready'))
let ctxSocket = null

export default {
  id: ID,
  name: 'Project Tree',
  register(ctx) {
    ctxRest = (repo, force) =>
      ctx.rest(`/graph?path=${encodeURIComponent(repo)}${force ? '&force=true' : ''}`, { timeoutMs: 120_000 })
    ctxDescribe = (repo, moduleId, llm) => {
      const body = { path: repo, module_id: moduleId }
      if (llm?.provider) body.provider = llm.provider
      if (llm?.model) body.model = llm.model
      return ctx.rest('/describe', { method: 'POST', body, timeoutMs: 300_000 })
    }
    ctxDescriptions = (repo, moduleId, llm) => {
      const body = { path: repo, module_id: moduleId }
      if (llm?.provider) body.provider = llm.provider
      if (llm?.model) body.model = llm.model
      return ctx.rest('/descriptions', { method: 'POST', body, timeoutMs: 300_000 })
    }
    ctxWatch = (repo) => ctx.rest(`/watch?path=${encodeURIComponent(repo)}`, { timeoutMs: 15_000 })
    ctxModels = () => ctx.rest('/models', { timeoutMs: 30_000 })
    ctxNames = (repo, llm, limit) => {
      const body = { path: repo }
      if (limit) body.limit = limit
      if (llm?.provider) body.provider = llm.provider
      if (llm?.model) body.model = llm.model
      return ctx.rest('/names', { method: 'POST', body, timeoutMs: 900_000 })
    }
    try { ctxSocket = (p, cb) => ctx.socket(p, cb) } catch { ctxSocket = null }

    ctx.i18n.register({
      en: {
        nav: 'Project Tree',
        openCommand: 'Open project tree',
        paneTitle: 'Project Tree',
        stats: (nodes, edges) => `${nodes} nodes · ${edges} edges`,
        refresh: 'Rescan repository',
        errorTitle: 'Failed to build the graph',
        emptyTitle: 'Empty graph',
        emptyMessage: 'Check the repository path',
      },
      ru: {
        nav: 'Дерево проекта',
        openCommand: 'Открыть дерево проекта',
        paneTitle: 'Дерево проекта',
        stats: (nodes, edges) => `${nodes} узлов · ${edges} рёбер`,
        refresh: 'Пересканировать репозиторий',
        errorTitle: 'Не удалось построить граф',
        emptyTitle: 'Пустой граф',
        emptyMessage: 'Проверь путь к репозиторию',
      },
    })

    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: '/skill-tree' },
        render: () => jsx(SkillTreePane, {}),
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        order: 51,
        data: { codicon: 'graph', label: ctx.i18n.t('nav'), path: '/skill-tree' },
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'skill-tree.open',
          label: ctx.i18n.t('openCommand'),
          keywords: ['tree', 'graph', 'project', 'структура', 'дерево', 'граф', 'проект'],
          run: () => host.navigate('/skill-tree'),
        },
      },
    ])
  },
}
