/**
 * Project Tree — «Атлас проекта».
 *
 * Репозиторий как звёздная карта: в центре — текущий узел (проект → сервис →
 * пакет → модуль), от него двумя крыльями расходятся дети. Подписи всегда
 * горизонтальные и не наезжают: строки разнесены по вертикали, крылья выгнуты
 * эллипсом и используют всю ширину панели.
 *
 * Навигация — буровление: клик по узлу с детьми делает его центром карты,
 * клик по центру, хлебной крошке или Esc возвращает на уровень выше.
 *
 * Данные — бэкенд skill-tree: /graph (с срезом ?dirs=), /dirs, /names,
 * /describe, /descriptions, /watch, WS /events. Уточнение для ИИ передаётся
 * в теле LLM-запросов и входит в ключ кэша на бэкенде.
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
const STAGE = 'atlas'

// ---------------------------------------------------------------- палитра

const SKY = {
  panel: 'rgba(8, 12, 24, 0.86)',
  border: 'rgba(140, 165, 220, 0.16)',
  ink: '#eef1f8',
  ink2: '#a8b2cc',
  ink3: '#6d7899',
  ink4: '#49536f',
  gold: '#f4dca4',
  goldSoft: 'rgba(244, 220, 164, 0.55)',
}

// Зоны (сервисы): светящиеся оттенки под тёмное небо.
const ZONES = [
  '#7fd4f0', '#9c8df0', '#f2a2c8', '#f3cb8c', '#8fe0b0',
  '#aebcf5', '#f0b6a2', '#7fe2d6', '#d9c7f7', '#bcd596',
  '#8fbdf2', '#e9a9e2',
]

function zoneColor(z) {
  if (z === null || z === undefined || z < 0) return SKY.gold
  return ZONES[((z % ZONES.length) + ZONES.length) % ZONES.length]
}

const ZOOM_MIN = 0.22
const ZOOM_MAX = 2.6
const ROW_H = 22           // шаг строки в крыле, мировые единицы
const ROW_BUDGET = 52       // сколько строк ещё считается «одним экраном»
const PAGE = 34            // строк на страницу, если детей больше
const CARD_W = 332
const HINT_MAX = 2000

const KIND_LABEL = {
  root: 'Проект', service: 'Сервис', group: 'Пакет', module: 'Модуль',
  function: 'Функция', class: 'Класс', instance: 'Инстанс',
}
const METHOD_COLORS = {
  GET: '#69d69b', POST: '#7fb4f5', PUT: '#f3b26a', DELETE: '#f2817d',
  PATCH: '#b99cf0', WEBSOCKET: '#6fd8d2', ALL: '#9aa4bf', OPTIONS: '#9aa4bf', HEAD: '#9aa4bf',
}
const EDGE_KIND_LABEL = { import: 'импорт', call: 'вызов', http: 'HTTP' }

const ACRONYMS = {
  api: 'API', http: 'HTTP', https: 'HTTPS', url: 'URL', uri: 'URI', id: 'ID',
  uuid: 'UUID', ai: 'AI', llm: 'LLM', ui: 'UI', ux: 'UX', js: 'JS', ts: 'TS',
  ws: 'WS', css: 'CSS', html: 'HTML', json: 'JSON', yaml: 'YAML', sql: 'SQL',
  db: 'DB', cli: 'CLI', sdk: 'SDK', jwt: 'JWT', oauth: 'OAuth', tg: 'TG',
  vk: 'VK', pdf: 'PDF', csv: 'CSV', sms: 'SMS', mcp: 'MCP',
}
const GENERIC_STEMS = new Set([
  'index', 'main', 'mod', 'init', '__init__', 'router', 'urls', 'views',
  'handlers', 'controller', 'controllers', 'api', 'core', 'utils', 'helpers',
  'models', 'schemas', 'services', 'tasks', 'events', 'routes', 'deps', 'middleware',
])

// ---------------------------------------------------------------- утилиты

function clamp(v, a, b) { return Math.min(b, Math.max(a, v)) }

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

function pluralRu(n, forms) {
  const m10 = n % 10
  const m100 = n % 100
  if (m10 === 1 && m100 !== 11) return forms[0]
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return forms[1]
  return forms[2]
}
function cnt(n, one, few, many) { return `${n} ${pluralRu(n, [one, few, many])}` }

function hexToRgba(hex, a) {
  let h = String(hex || '').trim().replace('#', '')
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  if (h.length !== 6) return `rgba(150,170,220,${a})`
  return `rgba(${parseInt(h.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)}, ${a})`
}

/** Детерминированный «шум» для звёздного фона. */
function hash01(i) {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453
  return x - Math.floor(x)
}

function fileStem(path) {
  const base = String(path || '').split('/').pop() || ''
  return base.replace(/\.[a-z0-9]+$/i, '')
}

function shortModuleCode(node, segs) {
  const stem = fileStem(node.path) || String(node.name || node.id).split(':').pop()
  if (GENERIC_STEMS.has(String(stem).toLowerCase()) && segs.length) return `${segs[segs.length - 1]}/${stem}`
  return stem
}

function starPath(r, waist = 0.15) {
  const w = r * waist
  return `M0,${-r} C${w},${-w} ${w},${-w} ${r},0 C${w},${w} ${w},${w} 0,${r} `
    + `C${-w},${w} ${-w},${w} ${-r},0 C${-w},${-w} ${-w},${-w} 0,${-r} Z`
}

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) : fallback
  } catch { return fallback }
}
function writeJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* noop */ }
}
function readStr(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback } catch { return fallback }
}
function writeStr(key, value) {
  try { localStorage.setItem(key, value) } catch { /* noop */ }
}

// ---------------------------------------------------------------- модель

function pathSegments(node, serviceName) {
  const p = String(node.path || '')
  if (p) {
    const parts = p.split('/').filter(Boolean)
    if (parts.length && parts[0] === serviceName) parts.shift()
    parts.pop() // имя файла
    return parts
  }
  const dotted = String(node.id.split(':').slice(1).join(':') || '')
  return dotted.split('.').slice(0, -1).filter(Boolean)
}

/**
 * Дерево проекта: проект → сервисы → пакеты (по каталогам файлов) → модули.
 * Пакеты строятся по пути файла, а не по dotted-id: имя каталога может
 * содержать точку («algoritm-frontend-2.0»), и она не должна резать дерево.
 */
function buildModel(graph) {
  const byId = new Map()
  const moduleOf = new Map()
  const childrenByParent = new Map()
  const graphById = new Map()

  for (const n of graph?.nodes || []) graphById.set(n.id, n)
  for (const n of graph?.nodes || []) {
    if (!n.parent) continue
    if (!childrenByParent.has(n.parent)) childrenByParent.set(n.parent, [])
    childrenByParent.get(n.parent).push(n)
  }

  const rootTitle = graph?.meta?.project
    || String(graph?.meta?.root || '').split('/').filter(Boolean).pop()
    || 'проект'
  const root = {
    id: 'root', kind: 'root', label: rootTitle, code: graph?.meta?.root || '',
    path: graph?.meta?.root || '', parentId: null, children: [], count: 0, zone: -1,
  }
  byId.set(root.id, root)

  const modulesByService = new Map()
  for (const n of graph?.nodes || []) {
    if (n.kind !== 'module') continue
    const svc = n.service || String(n.path || '').split('/')[0] || '—'
    if (!modulesByService.has(svc)) modulesByService.set(svc, [])
    modulesByService.get(svc).push(n)
  }
  const serviceList = (graph?.nodes || []).filter((n) => n.kind === 'service')
  if (!serviceList.length) {
    for (const name of modulesByService.keys()) serviceList.push({ id: `svc:${name}`, kind: 'service', name })
  }
  serviceList.sort((a, b) =>
    (modulesByService.get(b.name)?.length || 0) - (modulesByService.get(a.name)?.length || 0)
    || String(a.name).localeCompare(String(b.name), 'ru'))

  const attachModule = (m, parent, zone) => {
    const segs = pathSegments(m, m.service)
    const code = shortModuleCode(m, segs)
    const v = {
      id: m.id, kind: 'module', label: code, code, human: m.human_name || '',
      path: m.path || '', parentId: parent, children: [], count: 1,
      zone, node: m, badge: m.role_badge || 'regular',
    }
    byId.set(v.id, v)
    moduleOf.set(m.id, v.id)
    return v
  }

  const sortKids = (kids) => kids.sort((a, b) => {
    const ak = a.kind === 'module' ? 1 : 0
    const bk = b.kind === 'module' ? 1 : 0
    if (ak !== bk) return ak - bk
    return String(a.code || a.label).localeCompare(String(b.code || b.label), 'ru')
  })

  const trieToView = (t, service, parentId, prefix, zone) => {
    let name = t.name
    let node = t
    while (!node.mods.length && node.children.size === 1) {
      const [k, child] = node.children.entries().next().value
      name = name ? `${name}/${k}` : k
      node = child
    }
    const key = `${prefix}${name}`
    const v = {
      id: `pkg:${service}/${key}`, kind: 'group',
      label: prettifySegment(name.split('/').pop() || name) || name,
      code: key, path: key, parentId, children: [], count: 0, zone, service,
    }
    byId.set(v.id, v)
    const kids = []
    for (const [, ch] of node.children) kids.push(trieToView(ch, service, v.id, `${key}/`, zone))
    for (const m of node.mods) kids.push(attachModule(m, v.id, zone))
    v.children = sortKids(kids)
    v.count = v.children.reduce((s, k) => s + (k.count || 0), 0)
    return v
  }

  serviceList.forEach((sv, zi) => {
    const mods = (modulesByService.get(sv.name) || []).slice().sort((a, b) =>
      String(a.path || a.id).localeCompare(String(b.path || b.id), 'ru'))
    const trie = { name: '', children: new Map(), mods: [] }
    for (const m of mods) {
      const segs = pathSegments(m, sv.name)
      let cur = trie
      for (const s of segs) {
        if (!cur.children.has(s)) cur.children.set(s, { name: s, children: new Map(), mods: [] })
        cur = cur.children.get(s)
      }
      cur.mods.push(m)
    }
    const v = {
      id: sv.id || `svc:${sv.name}`, kind: 'service',
      label: sv.name, code: sv.name, path: sv.path || sv.name,
      parentId: root.id, children: [], count: mods.length, zone: zi, node: sv, service: sv.name,
    }
    byId.set(v.id, v)
    const kids = []
    for (const [, ch] of trie.children) kids.push(trieToView(ch, sv.name, v.id, '', zi))
    for (const m of trie.mods) kids.push(attachModule(m, v.id, zi))
    v.children = sortKids(kids)
    root.children.push(v)
  })
  root.count = root.children.reduce((s, c) => s + c.count, 0)

  // функции/классы → их модуль (для карточки и связей)
  const moduleAncestorOf = (gn) => {
    let cur = gn
    const seen = new Set()
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      if (cur.kind === 'module') return cur.id
      cur = cur.parent ? graphById.get(cur.parent) : null
    }
    if (!gn) return null
    const colon = gn.id.indexOf(':')
    if (colon < 0) return null
    const service = gn.id.slice(0, colon)
    const parts = gn.id.slice(colon + 1).split('.')
    for (let i = parts.length - 1; i > 0; i--) {
      const cand = `${service}:${parts.slice(0, i).join('.')}`
      if (graphById.get(cand)?.kind === 'module') return cand
    }
    return null
  }
  for (const n of graph?.nodes || []) {
    if (n.kind === 'module' || moduleOf.has(n.id)) continue
    const mid = moduleAncestorOf(n)
    if (mid) moduleOf.set(n.id, mid)
  }

  return {
    root, byId, moduleOf, graphById, childrenByParent,
    services: root.children, stats: graph?.meta?.stats || {}, project: rootTitle,
  }
}

/** Дети узла модели: у модуля — его функции/классы из графа (лениво, с кэшем). */
function childrenOf(model, viewNode, cache) {
  if (!viewNode || viewNode.kind !== 'module' || !viewNode.node) return viewNode?.children || []
  if (cache && cache.has(viewNode.id)) return cache.get(viewNode.id)
  const raw = model.childrenByParent.get(viewNode.node.id) || []
  const kids = raw
    .filter((k) => k.kind === 'function' || k.kind === 'class' || k.kind === 'instance')
    .slice()
    .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id), 'ru'))
    .map((k) => ({
      id: k.id, kind: k.kind, label: k.name || String(k.id).split(':').pop(),
      code: k.name || '', path: viewNode.path, parentId: viewNode.id,
      children: [], count: 1, zone: viewNode.zone, node: k,
    }))
  if (cache) cache.set(viewNode.id, kids)
  return kids
}

// ---------------------------------------------------------------- карточка узла

function NodeCard({
  sel, graph, model, nameMode, summary, descriptions, descBusy,
  onReveal, onDrill, onSelectNode, onClose, onCopy, copied,
}) {
  const view = sel?.view || null
  const gn = sel?.graph || null
  if (!view && !gn) return null
  const kind = gn?.kind || view?.kind || 'module'
  const zone = view?.zone ?? (gn ? model.byId.get(model.moduleOf.get(gn.id))?.zone : -1) ?? -1
  const color = zoneColor(zone)

  const humanName = gn?.human_name || view?.human || ''
  const title = kind === 'root' ? model.project
    : (kind === 'module' && nameMode === 'human' && humanName) ? humanName
      : (gn?.name || view?.label || view?.code || gn?.id || '')
  const pathLine = gn?.path || view?.path || ''
  const codeName = kind === 'root' ? (graph?.meta?.root || '')
    : kind === 'module' ? (gn?.path || view?.code || '')
      : (gn?.id || view?.code || '')

  const stats = model.stats
  const eps = gn?.endpoints || []
  const explained = summary?.endpoints_explained || gn?.endpoints_explained || []
  const epDesc = (ep) => (explained.find((x) => x.method === ep.method && x.path === ep.path)?.description)
    || ep.docstring || ''
  const descText = (gn && descriptions?.[gn.id]) || gn?.description || ''
  const docLine = gn?.docstring ? (gn.docstring.split('\n').find((l) => l.trim()) || '').trim() : ''
  const parentGn = gn?.parent ? model.graphById.get(gn.parent) : null
  const kidsView = view ? childrenOf(model, view, null) : []
  const funcs = gn && gn.kind === 'module'
    ? (model.childrenByParent.get(gn.id) || []).filter((k) => k.kind === 'function' || k.kind === 'class')
    : []

  const svcCounts = (svcName) => {
    let mods = 0
    let funcsN = 0
    let classes = 0
    let endpoints = 0
    for (const n of graph?.nodes || []) {
      if (n.service !== svcName) continue
      if (n.kind === 'module') { mods++; endpoints += (n.endpoints || []).length }
      else if (n.kind === 'function') funcsN++
      else if (n.kind === 'class') classes++
    }
    return { mods, funcs: funcsN, classes, endpoints }
  }

  let explanation = ''
  if (kind === 'root') {
    explanation = `Корень проекта «${model.project}». ${cnt(stats.services || model.services.length, 'сервис', 'сервиса', 'сервисов')}, `
      + `${cnt(stats.module || 0, 'модуль', 'модуля', 'модулей')}, `
      + `${cnt(stats.nodes || 0, 'узел', 'узла', 'узлов')}, ${cnt(stats.edges || 0, 'связь', 'связи', 'связей')}.`
  } else if (kind === 'service') {
    const c = svcCounts(gn?.name || view?.label)
    explanation = `Сервис — каталог верхнего уровня «${gn?.name || view?.label}». `
      + `${cnt(c.mods, 'модуль', 'модуля', 'модулей')}, ${cnt(c.funcs, 'функция', 'функции', 'функций')}, `
      + `${cnt(c.classes, 'класс', 'класса', 'классов')}, ${cnt(c.endpoints, 'API-ручка', 'API-ручки', 'API-ручек')}.`
  } else if (kind === 'group') {
    explanation = `Пакет «${view?.code || view?.label}»: ${cnt(view?.count || 0, 'модуль', 'модуля', 'модулей')}`
      + `${view?.service ? ` в сервисе «${view.service}»` : ''}.`
  } else if (kind === 'module') {
    const modFuncs = funcs.filter((f) => f.kind === 'function').length
    const modClasses = funcs.filter((f) => f.kind === 'class').length
    explanation = `Модуль${gn?.service ? ` сервиса «${gn.service}»` : ''}. `
      + `${cnt(modFuncs, 'функция', 'функции', 'функций')}, ${cnt(modClasses, 'класс', 'класса', 'классов')}`
      + `${eps.length ? `, ${cnt(eps.length, 'API-ручка', 'API-ручки', 'API-ручек')}` : ''}.`
  } else if (kind === 'function') {
    explanation = `Функция${parentGn ? ` в ${parentGn.kind === 'class' ? 'классе' : 'модуле'} «${parentGn.name}»` : ''}.`
  } else if (kind === 'class') {
    explanation = `Класс${parentGn ? ` в модуле «${parentGn.name}»` : ''}.`
  } else {
    explanation = `Инстанс (объект) модуля${gn?.instance_of ? `: ${gn.instance_of}` : ''}.`
  }

  const Section = ({ title, children, right }) => jsxs('div', {
    className: 'st-sec',
    children: [
      jsxs('div', { className: 'st-sec-h', children: [jsx('span', { children: title }), right || null] }),
      children,
    ],
  })

  const linkRow = (key, prefix, label, hint, onClick, tone) => jsx('button', {
    type: 'button', className: 'st-row', onClick, title: hint ? `${label} · ${hint}` : label,
    children: [
      jsx('span', { className: 'st-row-arrow', style: tone ? { color: tone } : undefined, children: prefix }),
      jsx('span', { className: 'st-row-label', children: label }),
      hint ? jsx('span', { className: 'st-row-hint', children: hint }) : null,
    ],
  }, key)

  return jsxs('aside', {
    className: 'st-card',
    onMouseDown: (e) => e.stopPropagation(),
    children: [
      jsxs('div', { className: 'st-card-head', children: [
        jsxs('div', { className: 'st-card-title-wrap', children: [
          jsxs('div', { className: 'st-card-kind', children: [
            jsx('span', { className: 'st-dot', style: { background: color, boxShadow: `0 0 8px ${color}` } }),
            jsx('span', { children: KIND_LABEL[kind] || 'Узел' }),
          ] }),
          jsx('div', { className: 'st-card-title', title, children: title }),
          codeName ? jsx('div', { className: 'st-card-code', title: codeName, children: codeName }) : null,
          (pathLine && pathLine !== codeName)
            ? jsx('div', { className: 'st-card-path', title: pathLine, children: pathLine })
            : null,
        ] }),
        jsxs('div', { className: 'st-card-actions', children: [
          jsx('button', {
            type: 'button', className: 'st-icon', title: 'Скопировать путь',
            onClick: () => onCopy(pathLine || codeName),
            children: jsx(Codicon, { name: copied ? 'check' : 'copy' }),
          }),
          jsx('button', {
            type: 'button', className: 'st-icon', title: 'Закрыть (Esc)', onClick: onClose,
            children: jsx(Codicon, { name: 'close' }),
          }),
        ] }),
      ] }),
      jsxs('div', { className: 'st-card-body', children: [
        jsx('p', { className: 'st-expl', children: explanation }),

        (view && kidsView.length && view.kind !== 'module') ? jsxs(Section, {
          title: 'Внутри',
          right: jsx('button', {
            type: 'button', className: 'st-mini',
            onClick: () => onDrill(view.id),
            children: 'приблизить',
          }),
          children: jsx('div', {
            className: 'st-rows',
            children: kidsView.slice(0, 14).map((k) => linkRow(
              `kid-${k.id}`,
              k.kind === 'module' ? '·' : '▸',
              (nameMode === 'human' && k.human) ? k.human : (k.label || k.code),
              k.count > 1 ? String(k.count) : '',
              () => onSelectNode(k.id),
              zoneColor(k.zone),
            )),
          }),
        }) : null,

        kind === 'module' ? jsxs(Section, {
          title: 'Что делает',
          children: summary?.status === 'loading'
            ? jsxs('div', { className: 'st-busy', children: [jsx(GlyphSpinner, {}), jsx('span', { children: 'спрашиваю ИИ…' })] })
            : summary?.status === 'error'
              ? jsxs('div', { className: 'st-muted', children: [
                jsx('div', { children: 'саммари недоступно' }),
                jsx('div', { className: 'st-tiny', children: String(summary.error || '').slice(0, 180) }),
              ] })
              : (summary?.summary || gn?.summary)
                ? jsx('p', { className: 'st-text', children: summary?.summary || gn?.summary })
                : jsx('p', { className: 'st-italic', children: 'саммари ещё не сгенерировано' }),
        }) : null,

        (kind === 'function' || kind === 'class') ? jsxs(Section, {
          title: kind === 'function' ? 'Что делает функция' : 'Что делает класс',
          children: [
            gn?.signature ? jsx('pre', { className: 'st-sig', children: gn.signature }) : null,
            descText
              ? jsx('p', { className: 'st-text', children: descText })
              : docLine
                ? jsx('p', { className: 'st-text', children: docLine })
                : descBusy
                  ? jsxs('div', { className: 'st-busy', children: [jsx(GlyphSpinner, {}), jsx('span', { children: 'описание генерируется…' })] })
                  : jsx('p', { className: 'st-italic', children: 'описания пока нет' }),
            parentGn ? linkRow(
              'parent', '↳',
              `${KIND_LABEL[parentGn.kind] || parentGn.kind}: ${parentGn.name}`,
              '', () => onReveal(parentGn.id), color,
            ) : null,
          ],
        }) : null,

        eps.length ? jsxs(Section, {
          title: `API-ручки · ${eps.length}`,
          children: jsx('div', { className: 'st-eps', children: eps.slice(0, 20).map((ep) => {
            const mc = METHOD_COLORS[ep.method] || SKY.ink3
            const d = epDesc(ep)
            return jsxs('div', { className: 'st-ep', children: [
              jsxs('div', { className: 'st-ep-line', children: [
                jsx('span', {
                  className: 'st-method',
                  style: { color: mc, borderColor: hexToRgba(mc, 0.45), background: hexToRgba(mc, 0.1) },
                  children: ep.method,
                }),
                jsx('span', { className: 'st-ep-path', title: ep.path, children: ep.path }),
              ] }),
              d ? jsx('div', { className: 'st-ep-desc', children: d }) : null,
            ] }, `${ep.method} ${ep.path}`)
          }) }),
        }) : null,

        funcs.length ? jsxs(Section, {
          title: `Функции и классы · ${funcs.length}`,
          right: jsx('button', {
            type: 'button', className: 'st-mini',
            onClick: () => onDrill(view?.id || gn?.id),
            children: 'на карте',
          }),
          children: jsx('div', { className: 'st-rows', children: funcs.slice(0, 12).map((f) => linkRow(
            `fn-${f.id}`,
            f.kind === 'class' ? '◇' : 'ƒ',
            f.name || f.id, '',
            () => onSelectNode(f.id),
            f.kind === 'class' ? SKY.gold : SKY.ink2,
          )) }),
        }) : null,

        (sel?.conns && (sel.conns.out.length || sel.conns.inc.length)) ? jsxs(Section, {
          title: 'Связи',
          right: (sel.conns.outTotal + sel.conns.incTotal > sel.conns.out.length + sel.conns.inc.length)
            ? jsx('span', { className: 'st-tiny', children: `${sel.conns.outTotal + sel.conns.incTotal} всего` })
            : null,
          children: jsxs('div', { className: 'st-rows', children: [
            ...sel.conns.out.map((c) => linkRow(`o-${c.id}`, '→', c.label, c.kindLabel, () => onReveal(c.id))),
            ...sel.conns.inc.map((c) => linkRow(`i-${c.id}`, '←', c.label, c.kindLabel, () => onReveal(c.id))),
          ] }),
        }) : null,

        (sel?.http && (sel.http.out.length || sel.http.inc.length)) ? jsxs(Section, {
          title: 'HTTP между сервисами',
          children: jsxs('div', { className: 'st-rows', children: [
            ...sel.http.out.map((c) => linkRow(`ho-${c.id}`, '→', c.label, c.via, () => onReveal(c.id), SKY.gold)),
            ...sel.http.inc.map((c) => linkRow(`hi-${c.id}`, '←', c.label, c.via, () => onReveal(c.id), SKY.gold)),
          ] }),
        }) : null,
      ] }),
    ],
  })
}

// ---------------------------------------------------------------- раскладка

/**
 * Полная карта проекта в одном кадре: центр — проект, дальше кольцами сервисы,
 * пакеты и модули. Угол сектора пропорционален числу модулей в ветке, поэтому
 * большие сервисы занимают больше места, а маленькие не теряются.
 * Дальше раскладка не режется: видно всё, читаемость держит зум.
 */
const R_SERVICE = 430
const R_PKG_STEP = 190
const MOD_BASE = 840
const BAND_STEP = 27
const ARC_MIN = 6.6

function weightOf(model, n, cache) {
  if (n.kind === 'module') return 1
  const kids = childrenOf(model, n, cache)
  return Math.max(1, kids.length ? (n.count || kids.length) : 1)
}

function layoutGalaxy(model, cache) {
  const root = model.root
  const nodes = []
  const edges = []
  const posById = new Map()

  const pushNode = (view, x, y, angle, depth, parentPos, parentId) => {
    const node = {
      view, x, y, angle, depth,
      radius: view.kind === 'service' ? 7.5
        : view.kind === 'group' ? 5
          : (view.badge === 'api' || view.badge === 'core' ? 3.4 : 2.8),
      zone: view.zone,
    }
    nodes.push(node)
    posById.set(view.id, node)
    if (parentPos) {
      edges.push({ from: parentPos, to: node, zone: view.zone, kind: view.kind })
    }
    return node
  }

  // сервисы делят круг пропорционально числу модулей
  const services = root.children || []
  const svcWeights = services.map((s) => Math.max(1, s.count || 1))
  const totalW = svcWeights.reduce((a, b) => a + b, 0) || 1
  const GAP = 0.012
  let a = -Math.PI / 2

  const placePackage = (pkg, a0, a1, depth, parentPos) => {
    const mid = (a0 + a1) / 2
    const R = R_SERVICE + R_PKG_STEP * (depth - 1)
    const node = pushNode(pkg, Math.cos(mid) * R, Math.sin(mid) * R, mid, depth, parentPos, pkg.parentId)
    const kids = childrenOf(model, pkg, cache)
    if (!kids.length) return
    const groups = kids.filter((k) => k.kind !== 'module')
    const mods = kids.filter((k) => k.kind === 'module')
    const span = a1 - a0
    let cur = a0
    const totalKids = kids.reduce((s, k) => s + weightOf(model, k, cache), 0) || 1
    for (const g of groups) {
      const w = weightOf(model, g, cache)
      const sub = (span * w) / totalKids
      placePackage(g, cur, cur + sub, depth + 1, node)
      cur += sub
    }
    if (!mods.length) return
    // модули: веер по дуге, при нехватке места — следующий радиус (полоса)
    const modSpan = Math.max(0, a1 - cur)
    const from = mods.length && groups.length ? cur : a0
    const to = a1
    const bandStart = MOD_BASE + (depth - 1) * R_PKG_STEP * 0.55
    let i = 0
    let band = 0
    while (i < mods.length && band < 400) {
      const R2 = bandStart + band * BAND_STEP
      const arc = (to - from) * R2
      const cap = Math.max(2, Math.floor(arc / ARC_MIN))
      const take = Math.min(cap, mods.length - i)
      const phase = (band % 2) * 0.5
      for (let j = 0; j < take; j++) {
        const t = take === 1 ? 0.5 : clamp((j + phase) / (take - 1), 0, 1)
        const ang = from + (to - from) * (0.02 + 0.96 * t)
        pushNode(mods[i + j], Math.cos(ang) * R2, Math.sin(ang) * R2, ang, depth + 1, node, pkg.id)
      }
      i += take
      band++
    }
    void modSpan
  }

  services.forEach((svc, idx) => {
    const share = (svcWeights[idx] / totalW) * (Math.PI * 2)
    const a0 = a + GAP / 2
    const a1 = a + share - GAP / 2
    a += share
    const mid = (a0 + a1) / 2
    const node = pushNode(svc, Math.cos(mid) * R_SERVICE, Math.sin(mid) * R_SERVICE, mid, 1, { x: 0, y: 0 }, root.id)
    const kids = childrenOf(model, svc, cache)
    const groups = kids.filter((k) => k.kind !== 'module')
    const mods = kids.filter((k) => k.kind === 'module')
    const span = Math.max(0.001, a1 - a0)
    let cur = a0
    const totalKids = kids.reduce((s, k) => s + weightOf(model, k, cache), 0) || 1
    for (const g of groups) {
      const w = weightOf(model, g, cache)
      const sub = (span * w) / totalKids
      if (sub > 0.0005) placePackage(g, cur, cur + sub, 2, node)
      cur += sub
    }
    if (!mods.length) return
    const from = groups.length ? cur : a0
    let i = 0
    let band = 0
    while (i < mods.length && band < 400) {
      const R2 = MOD_BASE + band * BAND_STEP
      const arc = (a1 - from) * R2
      const cap = Math.max(2, Math.floor(arc / ARC_MIN))
      const take = Math.min(cap, mods.length - i)
      const phase = (band % 2) * 0.5
      for (let j = 0; j < take; j++) {
        const t = take === 1 ? 0.5 : clamp((j + phase) / (take - 1), 0, 1)
        const ang = from + (a1 - from) * (0.02 + 0.96 * t)
        pushNode(mods[i + j], Math.cos(ang) * R2, Math.sin(ang) * R2, ang, 2, node, svc.id)
      }
      i += take
      band++
    }
  })

  // границы и радиусы колец
  let minX = 0
  let maxX = 0
  let minY = 0
  let maxY = 0
  let maxR = 0
  for (const n of nodes) {
    minX = Math.min(minX, n.x)
    maxX = Math.max(maxX, n.x)
    minY = Math.min(minY, n.y)
    maxY = Math.max(maxY, n.y)
    maxR = Math.max(maxR, Math.hypot(n.x, n.y))
  }
  const pad = Math.max(140, maxR * 0.14)
  return {
    focus: root, nodes, edges, center: { x: 0, y: 0, r: 10 },
    spine: [],
    bounds: { minX: minX - pad, maxX: maxX + pad, minY: minY - pad * 0.6, maxY: maxY + pad * 0.6 },
    maxR, unit: 1.1, truncated: 0, spacing: 0,
  }
}

/** Сетка для попадания мышью: 7k узлов перебором на каждое движение — дорого. */
function buildHitIndex(layout) {
  const CELL = 70
  const grid = new Map()
  for (const n of layout.nodes) {
    const gx = Math.floor(n.x / CELL)
    const gy = Math.floor(n.y / CELL)
    const key = `${gx}:${gy}`
    let arr = grid.get(key)
    if (!arr) { arr = []; grid.set(key, arr) }
    arr.push(n)
  }
  return {
    pick(x, y, tol) {
      const r = Math.ceil(tol / CELL) + 1
      const gx = Math.floor(x / CELL)
      const gy = Math.floor(y / CELL)
      let best = null
      let bestD = tol * tol
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          const arr = grid.get(`${gx + dx}:${gy + dy}`)
          if (!arr) continue
          for (const n of arr) {
            const d = (n.x - x) ** 2 + (n.y - y) ** 2
            if (d < bestD) { bestD = d; best = n }
          }
        }
      }
      return best
    },
  }
}

function fitCam(bounds, size, reserveRight) {
  const W = Math.max(160, size.width - reserveRight - 28)
  const H = Math.max(140, size.height - 32)
  const bw = Math.max(1, bounds.maxX - bounds.minX)
  const bh = Math.max(1, bounds.maxY - bounds.minY)
  const k = clamp(Math.min(W / bw, H / bh), 0.05, 1.6)
  const cx = (bounds.minX + bounds.maxX) / 2
  const cy = (bounds.minY + bounds.maxY) / 2
  return { x: (size.width - reserveRight) / 2 - cx * k, y: size.height / 2 - cy * k, k }
}

// ---------------------------------------------------------------- обзор проекта

/** Мини-карта: весь проект колесом, с отметкой текущего узла. Навигация кликом. */
function Overview({ model, focusId, onPick }) {
  const W = 172
  const H = 118
  const cx = W / 2
  const cy = H / 2
  const R = 48

  const { items, arcs } = useMemo(() => {
    const svcs = model.services || []
    const weights = svcs.map((s) => Math.max(1, Math.min(46, (s.children || []).length || 1)))
    const total = weights.reduce((a, b) => a + b, 0) || 1
    let a0 = -Math.PI / 2
    const out = []
    const sectors = []
    svcs.forEach((s, i) => {
      const span = (weights[i] / total) * Math.PI * 2
      const mid = a0 + span / 2
      sectors.push({
        id: s.id, zone: s.zone, a0, a1: a0 + span,
        x0: cx + Math.cos(a0) * R, y0: cy + Math.sin(a0) * R,
        x1: cx + Math.cos(a0 + span) * R, y1: cy + Math.sin(a0 + span) * R,
        large: span > Math.PI ? 1 : 0,
      })
      out.push({
        id: s.id, kind: 'service', zone: s.zone, label: s.label, count: s.count,
        x: cx + Math.cos(mid) * R * 0.5, y: cy + Math.sin(mid) * R * 0.5, r: 2.6,
      })
      const kids = (s.children || []).slice(0, 30)
      for (let k = 0; k < kids.length; k++) {
        const t = kids.length === 1 ? 0.5 : (k + 0.5) / kids.length
        const a = a0 + span * 0.1 + span * 0.8 * t
        out.push({
          id: kids[k].id, kind: kids[k].kind, zone: s.zone, label: kids[k].label,
          count: kids[k].count, x: cx + Math.cos(a) * R, y: cy + Math.sin(a) * R, r: 1.3,
        })
      }
      a0 += span
    })
    return { items: out, arcs: sectors }
  }, [model])

  const trail = useMemo(() => {
    const s = new Set()
    let cur = model.byId.get(focusId)
    let guard = 0
    while (cur && guard++ < 30) {
      s.add(cur.id)
      cur = cur.parentId ? model.byId.get(cur.parentId) : null
    }
    return s
  }, [model, focusId])

  return jsxs('div', {
    className: 'st-overview',
    onMouseDown: (e) => e.stopPropagation(),
    children: [
      jsx('div', { className: 'st-overview-cap', children: 'обзор проекта' }),
      jsxs('svg', {
        width: W, height: H, style: { display: 'block' },
        children: [
          jsx('circle', { cx, cy, r: R, fill: 'none', stroke: 'rgba(150,175,230,0.16)', strokeWidth: 1 }),
          ...arcs.map((s) => jsx('path', {
            d: `M${cx},${cy} L${s.x0},${s.y0} A${R},${R} 0 ${s.large},1 ${s.x1},${s.y1} Z`,
            fill: zoneColor(s.zone), opacity: 0.1, pointerEvents: 'none',
          }, `oa-${s.id}`)),
          jsx('circle', { cx, cy, r: 2.4, fill: SKY.gold, opacity: 0.9 }),
          ...items.map((it) => {
            const color = zoneColor(it.zone)
            const on = trail.has(it.id)
            return jsxs('g', {
              className: 'st-ov-dot',
              onClick: (e) => { e.stopPropagation(); onPick(it.id) },
              children: [
                jsx('circle', { cx: it.x, cy: it.y, r: it.r + 2.4, fill: 'transparent' }),
                jsx('circle', { cx: it.x, cy: it.y, r: it.r, fill: color, opacity: on ? 1 : 0.55 }),
                it.id === focusId ? jsx('circle', {
                  cx: it.x, cy: it.y, r: it.r + 2.6, fill: 'none', stroke: SKY.gold, strokeWidth: 1.2,
                }) : null,
                jsx('title', { children: `${it.label}${it.count > 1 ? ` · ${it.count}` : ''}` }),
              ],
            }, `od-${it.id}`)
          }),
          jsx('circle', {
            cx, cy, r: 4, fill: 'none', stroke: SKY.gold, strokeWidth: 1,
            opacity: focusId === 'root' ? 0.9 : 0.35,
          }),
        ],
      }),
    ],
  })
}

// ---------------------------------------------------------------- карта

function StarMap({
  model, layout, selectedId, onSelect, nameMode, cam, camLive,
  hover, setHover, matches, relations, httpLinks, unit: propUnit, onZoomEnd,
}) {
  const wrapRef = useRef(null)
  const svgRef = useRef(null)
  const drag = useRef(null)
  const moved = useRef(false)
  const hoverRaf = useRef(0)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [lodK, setLodK] = useState(0.3)

  const unit = propUnit || layout.unit || 1.1
  const screen = (px) => px * unit
  const sceneRef = useRef(null)
  const camFallback = useRef(cam)
  const camRef = camLive || camFallback

  const applyTransform = useCallback((c, flying) => {
    const el = sceneRef.current
    if (!el) return
    el.classList.toggle('is-fly', !!flying)
    el.style.transform = `translate(${c.x}px, ${c.y}px) scale(${c.k})`
    el.style.setProperty('--u', String(1 / Math.max(0.04, c.k)))
  }, [])

  useEffect(() => { applyTransform(cam, true) }, [cam, applyTransform])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return undefined
    const update = () => {
      const r = el.getBoundingClientRect()
      setSize({ width: Math.round(r.width), height: Math.round(r.height) })
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const hit = useMemo(() => buildHitIndex(layout), [layout])

  const endGesture = useCallback((k) => {
    setLodK(k)
    if (onZoomEnd) onZoomEnd(k)
  }, [onZoomEnd])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return undefined
    let timer = 0
    const onWheel = (e) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const factor = Math.exp(-e.deltaY * 0.0016)
      const v = camRef.current
      const nk = clamp(v.k * factor, 0.04, 3.2)
      const nx = mx - ((mx - v.x) * nk) / v.k
      const ny = my - ((my - v.y) * nk) / v.k
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) return
      const next = { x: nx, y: ny, k: nk }
      camRef.current = next
      applyTransform(next, false)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => endGesture(camRef.current.k), 220)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      window.clearTimeout(timer)
    }
  }, [applyTransform, endGesture])

  const worldAt = (clientX, clientY) => {
    const rect = wrapRef.current?.getBoundingClientRect()
    const c = camRef.current
    return {
      x: (clientX - (rect?.left || 0) - c.x) / c.k,
      y: (clientY - (rect?.top || 0) - c.y) / c.k,
      k: c.k,
    }
  }

  const onMouseDown = (e) => {
    if (e.target.closest && e.target.closest('button, input, select, textarea, aside')) return
    moved.current = false
    drag.current = { sx: e.clientX, sy: e.clientY, x: camRef.current.x, y: camRef.current.y }
  }
  const onMouseMove = (e) => {
    const d = drag.current
    if (d) {
      const dx = e.clientX - d.sx
      const dy = e.clientY - d.sy
      if (Math.abs(dx) + Math.abs(dy) > 3) moved.current = true
      const next = { x: d.x + dx, y: d.y + dy, k: camRef.current.k }
      camRef.current = next
      applyTransform(next, false)
      return
    }
    // наведение: попадание считаем в экранных пикселях
    const w = worldAt(e.clientX, e.clientY)
    const tol = Math.max(3.5, 6 / w.k)
    const node = hit.pick(w.x, w.y, tol)
    window.cancelAnimationFrame(hoverRaf.current)
    hoverRaf.current = requestAnimationFrame(() => {
      if (!node) { setHover(null); return }
      setHover({ id: node.view.id, x: e.clientX, y: e.clientY })
    })
  }
  const onMouseUp = () => {
    if (drag.current) { drag.current = null; endGesture(camRef.current.k) }
  }

  const onClick = (e) => {
    if (moved.current) return
    const w = worldAt(e.clientX, e.clientY)
    const node = hit.pick(w.x, w.y, Math.max(3.5, 7 / w.k))
    onSelect(node ? node.view.id : null, e.shiftKey)
  }

  // --- слои: рёбра и точки собираем в один path на зону (иначе 7k элементов)
  const layers = useMemo(() => {
    const edgePaths = new Map()
    const dotPaths = new Map()
    const pkgNodes = []
    const svcNodes = []
    for (const n of layout.nodes) {
      const z = String(n.zone)
      if (n.view.kind === 'module') {
        const r = n.radius
        dotPaths.set(z, `${dotPaths.get(z) || ''}M${(n.x - r).toFixed(1)},${n.y.toFixed(1)}`
          + `a${r},${r} 0 1,0 ${(r * 2).toFixed(1)},0a${r},${r} 0 1,0 ${(-r * 2).toFixed(1)},0`)
      } else if (n.view.kind === 'service') svcNodes.push(n)
      else pkgNodes.push(n)
    }
    for (const e of layout.edges) {
      const z = String(e.zone)
      edgePaths.set(z, `${edgePaths.get(z) || ''}M${e.from.x.toFixed(1)},${e.from.y.toFixed(1)}L${e.to.x.toFixed(1)},${e.to.y.toFixed(1)}`)
    }
    return { edgePaths: [...edgePaths.entries()], dotPaths: [...dotPaths.entries()], pkgNodes, svcNodes }
  }, [layout])

  const zones = useMemo(() => {
    const seen = new Map()
    for (const n of layout.nodes) if (!seen.has(n.zone)) seen.set(n.zone, n)
    return [...seen.entries()].map(([zone, n]) => ({ zone, x: n.x, y: n.y }))
  }, [layout])

  const starDots = useMemo(() => {
    const dots = []
    for (let i = 0; i < 26; i++) {
      dots.push({
        x: hash01(i * 3 + 1) * 260,
        y: hash01(i * 3 + 2) * 260,
        r: 0.5 + hash01(i * 3 + 3) * 1.3,
        o: 0.1 + hash01(i * 3 + 4) * 0.42,
      })
    }
    return dots
  }, [])

  const labelOf = (view) => {
    if (view.kind === 'module') {
      if (nameMode === 'human' && (view.node?.human_name || view.human)) return view.node?.human_name || view.human
      return view.code || view.label
    }
    return view.label || view.code || ''
  }

  const selNode = selectedId ? layout.nodes.find((n) => n.view.id === selectedId) : null
  const hoverNode = hover ? layout.nodes.find((n) => n.view.id === hover.id) : null

  // --- подписи: LOD по зуму + жадное скрытие пересечений (в экранных px)
  const labels = useMemo(() => {
    const k = lodK
    const kk = camRef.current.k || k
    const w = size.width
    const h = size.height
    if (!w || !h) return []
    const related = new Set()
    for (const r of relations || []) related.add(r.to.view.id)
    const cands = []
    const consider = (n, prio, fs) => {
      const v = n.view
      if (v.kind === 'module' && kk < 1.05 && v.id !== selectedId && v.id !== hover?.id && !related.has(v.id)) return
      if (v.kind === 'group' && kk < 0.5 && v.id !== selectedId && (v.count || 0) < 25) return
      const sx = n.x * kk + camRef.current.x
      const sy = n.y * kk + camRef.current.y
      if (sx < -120 || sy < -30 || sx > w + 60 || sy > h + 30) return
      let text = labelOf(v)
      if (v.kind === 'service' && v.count) text = `${text} · ${v.count}`
      if (!text) return
      cands.push({ n, text, prio, fs, sx, sy })
    }
    for (const n of layout.nodes) {
      const v = n.view
      if (v.kind === 'service') consider(n, v.id === selectedId ? 100 : 92, 13.5)
      else if (v.kind === 'group') consider(n, v.id === selectedId ? 100 : (v.count || 0) >= 25 ? 74 : 58, 11)
      else {
        const focus = v.id === selectedId || v.id === hover?.id || related.has(v.id)
        if (focus) consider(n, 98, 10.5)
        else if (kk >= 1.05) consider(n, 40, 9.5)
      }
    }
    cands.sort((a, b) => b.prio - a.prio)
    const accepted = []
    const out = []
    for (const c of cands) {
      const width = Math.max(14, c.text.length * c.fs * 0.56)
      const box = {
        x1: c.sx - width / 2 - 3, x2: c.sx + width / 2 + 3,
        y1: c.sy - c.fs * 0.75, y2: c.sy + c.fs * 0.75,
      }
      if (accepted.some((o) => !(box.x2 < o.x1 || box.x1 > o.x2 || box.y2 < o.y1 || box.y1 > o.y2))) continue
      accepted.push(box)
      out.push({ ...c, width })
      if (out.length > 90) break
    }
    return out
  }, [layout, lodK, size.width, size.height, selectedId, hover?.id, nameMode, relations])

  return jsxs('div', {
    ref: wrapRef,
    className: 'st-map',
    onMouseDown, onMouseMove, onMouseUp, onMouseLeave: onMouseUp, onClick,
    children: [
      jsxs('svg', {
        ref: svgRef,
        className: cn('st-svg', drag.current && 'is-drag'),
        width: size.width || 1,
        height: size.height || 1,
        children: [
          jsxs('defs', {
            children: [
              ...zones.map((z) => jsxs('radialGradient', {
                id: `neb-${z.zone}`, key: `ng-${z.zone}`,
                children: [
                  jsx('stop', { offset: '0%', stopColor: zoneColor(z.zone), stopOpacity: 0.22 }),
                  jsx('stop', { offset: '55%', stopColor: zoneColor(z.zone), stopOpacity: 0.07 }),
                  jsx('stop', { offset: '100%', stopColor: zoneColor(z.zone), stopOpacity: 0 }),
                ],
              })),
              jsxs('radialGradient', {
                id: 'halo-focus',
                children: [
                  jsx('stop', { offset: '0%', stopColor: SKY.gold, stopOpacity: 0.8 }),
                  jsx('stop', { offset: '45%', stopColor: SKY.gold, stopOpacity: 0.16 }),
                  jsx('stop', { offset: '100%', stopColor: SKY.gold, stopOpacity: 0 }),
                ],
              }),
              jsx('pattern', {
                id: 'st-stars', width: 260, height: 260, patternUnits: 'userSpaceOnUse',
                children: starDots.map((s, i) => jsx('circle', {
                  cx: s.x, cy: s.y, r: s.r, fill: '#cfe0ff', opacity: s.o,
                }, `sd${i}`)),
              }),
              jsx('marker', {
                id: 'st-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5,
                markerWidth: 5.5, markerHeight: 5.5, orient: 'auto-start-reverse',
                children: jsx('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: SKY.gold }),
              }),
            ],
          }),

          jsxs('g', {
            ref: sceneRef,
            className: 'st-scene',
            children: [
              jsx('rect', {
                x: -8000, y: -8000, width: 16000, height: 16000,
                fill: 'url(#st-stars)', pointerEvents: 'none',
              }),

              zones.map((z) => jsx('circle', {
                cx: z.x, cy: z.y, r: 320, fill: `url(#neb-${z.zone})`, pointerEvents: 'none',
              }, `neb-${z.zone}`)),

              [R_SERVICE, R_SERVICE + R_PKG_STEP, R_SERVICE + R_PKG_STEP * 2].map((r, i) => jsx('circle', {
                cx: 0, cy: 0, r, fill: 'none', stroke: 'rgba(150,175,230,0.10)',
                strokeWidth: screen(1), strokeDasharray: `${screen(2)} ${screen(10)}`, pointerEvents: 'none',
              }, `ring-${i}`)),

              // ветви
              layers.edgePaths.map(([zone, d]) => jsx('path', {
                d, fill: 'none', stroke: zoneColor(Number(zone)), strokeOpacity: 0.3,
                strokeWidth: screen(0.9), pointerEvents: 'none',
              }, `ep-${zone}`)),

              // связи выбранного узла
              ...(selNode ? (relations || []).map((r, i) => {
                const a = selNode
                const dx = r.to.x - a.x
                const dy = r.to.y - a.y
                return jsx('path', {
                  d: `M${a.x},${a.y} C${a.x + dx * 0.3},${a.y + dy * 0.08} ${r.to.x - dx * 0.3},${r.to.y - dy * 0.08} ${r.to.x},${r.to.y}`,
                  fill: 'none', stroke: SKY.gold, strokeOpacity: 0.5,
                  strokeWidth: screen(1.2), strokeDasharray: `${screen(4)} ${screen(4)}`,
                  markerEnd: 'url(#st-arrow)', pointerEvents: 'none',
                }, `rel-${i}`)
              }) : []),

              // http-связи сервисов
              ...(httpLinks || []).map((l, i) => {
                const a = layers.svcNodes.find((n) => n.view.label === l.from)
                const b = layers.svcNodes.find((n) => n.view.label === l.to)
                if (!a || !b) return null
                const dx = b.x - a.x
                const dy = b.y - a.y
                return jsx('path', {
                  d: `M${a.x},${a.y} Q${a.x + dx * 0.5 - dy * 0.25},${a.y + dy * 0.5 + dx * 0.25} ${b.x},${b.y}`,
                  fill: 'none', stroke: SKY.gold, strokeOpacity: 0.32, strokeWidth: screen(1.2),
                  strokeDasharray: `${screen(6)} ${screen(5)}`, pointerEvents: 'none',
                }, `h-${i}`)
              }),

              // модули — пыль по зонам
              layers.dotPaths.map(([zone, d]) => jsx('path', { d, fill: zoneColor(Number(zone)), opacity: 0.88 }, `dp-${zone}`)),

              // пакеты
              layers.pkgNodes.map((n) => jsx('circle', {
                cx: n.x, cy: n.y, r: n.radius,
                fill: hexToRgba(zoneColor(n.zone), 0.92), stroke: 'rgba(255,255,255,0.5)',
                strokeWidth: screen(0.6),
              }, `pk-${n.view.id}`)),

              // сервисы
              layers.svcNodes.map((n) => jsxs('g', { children: [
                jsx('circle', {
                  cx: n.x, cy: n.y, r: n.radius * 3.2, fill: hexToRgba(zoneColor(n.zone), 0.12),
                  pointerEvents: 'none',
                }),
                jsx('circle', {
                  cx: n.x, cy: n.y, r: n.radius, fill: zoneColor(n.zone),
                  stroke: 'rgba(255,255,255,0.7)', strokeWidth: screen(0.8),
                }),
              ] }, `sv-${n.view.id}`)),

              // выделение / совпадения поиска
              ...(selNode ? [
                jsx('circle', {
                  key: 'sel-ring', cx: selNode.x, cy: selNode.y, r: selNode.radius + screen(6),
                  fill: 'none', stroke: SKY.gold, strokeWidth: screen(1.5), className: 'st-sel',
                  pointerEvents: 'none',
                }, 'sel-ring'),
              ] : []),
              ...(matches ? layout.nodes.filter((n) => matches.has(n.view.id)).slice(0, 400).map((n) => jsx('circle', {
                cx: n.x, cy: n.y, r: n.radius + screen(3.4), fill: 'none',
                stroke: SKY.gold, strokeOpacity: 0.45, strokeWidth: screen(0.8),
              }, `mt-${n.view.id}`)) : []),

              // центр
              jsxs('g', {
                style: { cursor: 'pointer' },
                onClick: (ev) => { ev.stopPropagation(); onSelect('root', false) },
                children: [
                  jsx('circle', { cx: 0, cy: 0, r: 46, fill: 'url(#halo-focus)', pointerEvents: 'none' }),
                  jsx('path', { d: starPath(layout.center.r), fill: SKY.gold, stroke: 'rgba(255,255,255,0.7)', strokeWidth: screen(0.6) }),
                  jsx('circle', { cx: 0, cy: 0, r: 2.6, fill: '#fff', opacity: 0.95, pointerEvents: 'none' }),
                  jsx('text', {
                    x: 0, y: screen(20), className: 'st-label', textAnchor: 'middle',
                    fontSize: 'calc(12px * var(--u))', fontWeight: 600, fill: SKY.gold,
                    children: model.project,
                  }),
                ],
              }),

              // подписи
              labels.map((c) => jsx('text', {
                x: c.n.x, y: c.n.y, className: 'st-label',
                fontSize: `calc(${c.fs}px * var(--u))`,
                fontWeight: c.n.view.kind === 'service' ? 600 : 450,
                fill: c.n.view.kind === 'service' ? SKY.ink
                  : (c.n.view.id === selectedId || c.n.view.id === hover?.id) ? SKY.ink : SKY.ink2,
                textAnchor: 'middle', dominantBaseline: 'middle',
                children: c.text.length > 42 ? `${c.text.slice(0, 41)}…` : c.text,
              }, `lb-${c.n.view.id}`)),
            ],
          }),
        ],
      }),

      hoverNode ? (() => {
        const v = hoverNode.view
        const rect = wrapRef.current?.getBoundingClientRect()
        const x = rect ? clamp(hover.x - rect.left + 14, 8, Math.max(8, (rect.width || 320) - 268)) : 8
        const y = rect ? clamp(hover.y - rect.top + 12, 8, Math.max(8, (rect.height || 320) - 112)) : 8
        return jsxs('div', {
          className: 'st-tip', style: { left: x, top: y },
          children: [
            jsxs('div', { className: 'st-tip-head', children: [
              jsx('span', { className: 'st-dot', style: { background: zoneColor(v.zone) } }),
              jsx('span', { children: KIND_LABEL[v.kind] || 'Узел' }),
              v.count > 1 ? jsx('span', { className: 'st-tip-count', children: String(v.count) }) : null,
            ] }),
            jsx('div', { className: 'st-tip-title', children: labelOf(v) }),
            v.node?.path ? jsx('div', { className: 'st-tip-path', children: v.node.path }) : null,
            jsx('div', { className: 'st-tip-hint', children: 'клик — карточка' }),
          ],
        })
      })() : null,
    ],
  })
}

// ---------------------------------------------------------------- диалог сборки

const EMPTY_BUILD = { scope: [], hint: '' }

function loadBuilds() {
  const v = readJson('skill-tree:builds', {})
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

function maximalPaths(picked) {
  const out = []
  for (const p of [...picked].sort((a, b) => a.length - b.length)) {
    if (!out.some((q) => p === q || p.startsWith(`${q}/`))) out.push(p)
  }
  return out
}

function BuildDialog({ repo, scope, hint, llm, providers, providerRow, onLlm, onApply, onClose }) {
  const { data: tree, isLoading, error } = useQuery({
    queryKey: [ID, 'dirs', repo],
    queryFn: () => ctxDirs(repo),
    enabled: !!repo,
    staleTime: 120_000,
    retry: 1,
  })
  const [picked, setPicked] = useState(() => new Set(scope))
  const [text, setText] = useState(hint || '')
  const [openTops, setOpenTops] = useState(() => new Set())
  const tops = tree?.dirs || []
  const filesOf = useMemo(() => {
    const m = new Map()
    for (const t of tops) {
      m.set(t.path, t.total)
      for (const c of t.children || []) m.set(c.path, c.total)
    }
    return m
  }, [tops])
  const chosen = useMemo(() => maximalPaths(picked), [picked])
  const files = chosen.reduce((s, p) => s + (filesOf.get(p) || 0), 0)

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const toggle = (p) => setPicked((prev) => {
    const next = new Set(prev)
    if (next.has(p)) next.delete(p)
    else next.add(p)
    return next
  })
  const toggleOpen = (p) => setOpenTops((prev) => {
    const next = new Set(prev)
    if (next.has(p)) next.delete(p)
    else next.add(p)
    return next
  })

  // любая глубина: родитель отмечает всё поддерево, ребёнок — только себя
  const hasPickedDescendant = (node) => {
    for (const c of node.children || []) {
      if (picked.has(c.path) || hasPickedDescendant(c)) return true
    }
    return false
  }

  const rowEl = (node, depth, kids, open, indeterminate) => jsxs('div', {
    className: 'st-dir', style: { paddingLeft: 4 + Math.min(depth, 8) * 14 },
    children: [
      (kids && kids.length)
        ? jsx('button', {
          type: 'button', className: 'st-dir-arrow',
          onClick: () => toggleOpen(node.path), children: open ? '▾' : '▸',
        })
        : jsx('span', { className: 'st-dir-arrow' }),
      jsx('input', {
        type: 'checkbox', className: 'st-check',
        checked: picked.has(node.path),
        ref: (el) => { if (el) el.indeterminate = !!indeterminate },
        onChange: () => toggle(node.path),
      }),
      jsx('button', {
        type: 'button', className: 'st-dir-name',
        title: `${node.path} — py: ${node.py}, js/ts: ${node.js}`,
        onClick: () => toggle(node.path), children: node.name,
      }),
      jsx('span', { className: 'st-dir-count', children: String(node.total) }),
    ],
  }, node.path)

  const renderNode = (node, depth) => {
    const kids = node.children || []
    const open = openTops.has(node.path)
    const indeterminate = !picked.has(node.path) && hasPickedDescendant(node)
    const out = [rowEl(node, depth, kids, open, indeterminate)]
    if (open) {
      const shown = kids.slice(0, 40)
      for (const c of shown) out.push(...renderNode(c, depth + 1))
      if (kids.length > shown.length) {
        out.push(jsx('div', {
          className: 'st-dir-more', style: { paddingLeft: 4 + (depth + 1) * 14 },
          children: `…ещё ${kids.length - shown.length} подпапок`,
        }, `more-${node.path}`))
      }
    }
    return out
  }

  const rows = []
  for (const t of tops) rows.push(...renderNode(t, 0))

  const listBody = isLoading
    ? jsx('div', { className: 'st-dialog-empty', children: 'Читаю каталоги…' })
    : error
      ? jsx('div', { className: 'st-dialog-error', children: `Не удалось прочитать каталоги: ${String(error?.message || error)}` })
      : !tops.length
        ? jsx('div', { className: 'st-dialog-empty', children: 'В репозитории нет .py/.js/.ts для сборки.' })
        : rows

  return jsx('div', {
    className: 'st-overlay',
    onMouseDown: (e) => { if (e.target === e.currentTarget) onClose() },
    children: jsxs('div', {
      className: 'st-dialog',
      children: [
        jsxs('div', { className: 'st-dialog-head', children: [
          jsx('div', { className: 'st-dialog-title', children: 'Сборка карты' }),
          jsx('div', { className: 'st-dialog-repo', title: repo, children: repo }),
          jsx('button', { type: 'button', className: 'st-icon', onClick: onClose, title: 'Закрыть (Esc)', children: '✕' }),
        ] }),
        jsxs('div', { className: 'st-dialog-quick', children: [
          jsx('button', { type: 'button', className: 'st-mini', onClick: () => setPicked(new Set()), children: 'весь репозиторий' }),
          jsx('button', {
            type: 'button', className: 'st-mini',
            onClick: () => setPicked(new Set(tops.map((t) => t.path))), children: 'все каталоги',
          }),
          jsx('span', {
            className: 'st-dialog-summary',
            children: chosen.length ? `${chosen.length} кат. · ≈${files} файлов` : 'без ограничений',
          }),
        ] }),
        jsx('div', { className: 'st-dialog-list', children: listBody }),
        jsxs('div', { className: 'st-dialog-hint', children: [
          jsx('div', { className: 'st-dialog-label', children: 'Уточнение для ИИ (необязательно)' }),
          jsx('textarea', {
            className: 'st-textarea', value: text, rows: 3, maxLength: HINT_MAX, spellCheck: false,
            onChange: (e) => setText(e.target.value),
            placeholder: 'Например: это игра на Godot; имена модулей — по игровым системам, а не по файлам.',
          }),
          jsx('div', {
            className: 'st-dialog-note',
            children: 'Добавляется к инструкциям при генерации имён, саммари и описаний. Изменение текста пересчитывает подписи.',
          }),
        ] }),
        jsxs('div', { className: 'st-dialog-llm', children: [
          jsx('span', { className: 'st-dialog-label', children: 'Модель для ИИ' }),
          jsxs('select', {
            className: 'st-select', value: llm.provider || '',
            onChange: (e) => onLlm({ provider: e.target.value, model: '' }),
            children: [
              !providers.length ? jsx('option', { value: '', children: 'нет провайдеров' }) : null,
              ...providers.map((p) => jsx('option', { value: p.id, children: p.label || p.id }, p.id)),
            ],
          }),
          jsxs('select', {
            className: 'st-select st-select-wide', value: llm.model || '',
            onChange: (e) => onLlm({ provider: llm.provider, model: e.target.value }),
            children: [
              (llm.model && !(providerRow?.models || []).includes(llm.model))
                ? jsx('option', { value: llm.model, children: llm.model }) : null,
              ...(providerRow?.models || []).map((m) => jsx('option', { value: m, children: m }, m)),
            ],
          }),
        ] }),
        jsxs('div', { className: 'st-dialog-foot', children: [
          jsx('button', { type: 'button', className: 'st-mini', onClick: onClose, children: 'Отмена' }),
          jsx('button', {
            type: 'button', className: 'st-primary',
            onClick: () => onApply({ scope: chosen, hint: text.trim().slice(0, HINT_MAX) }),
            children: 'Собрать карту',
          }),
        ] }),
      ],
    }),
  })
}

// ---------------------------------------------------------------- панель

function SkillTreePane() {
  return jsx(TreeErrorBoundary, { children: jsx(SkillTreePaneInner, {}) })
}

function SkillTreePaneInner() {
  const t = usePluginI18n(ID)
  const searchRef = useRef(null)
  const mapWrapRef = useRef(null)
  const childCache = useRef(new Map())
  const inflight = useRef(new Set())
  const descInflight = useRef(new Set())
  const descRequested = useRef(new Set())
  const namesBusyRef = useRef(false)
  const namesAutoDone = useRef(new Set())
  const prevSel = useRef(null)
  const lastFit = useRef('')

  const [repo, setRepo] = useState(() => readStr('skill-tree:repo', ''))
  const [repoDraft, setRepoDraft] = useState(repo)
  const [repoEditing, setRepoEditing] = useState(!readStr('skill-tree:repo', ''))
  const [nameMode, setNameMode] = useState(() => readStr('skill-tree:nameMode', 'human'))
  const [builds, setBuilds] = useState(loadBuilds)
  const [buildOpen, setBuildOpen] = useState(false)
  const [buildTick, setBuildTick] = useState(0)
  const [search, setSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [selectedId, setSelectedId] = useState(null)
  const [focusId, setFocusId] = useState('root')
  const [page, setPage] = useState(0)
  const [hover, setHover] = useState(null)
  const [cam, setCam] = useState({ x: 0, y: 0, k: 0.8 })
  const [unit, setUnit] = useState(1.2)
  const camLive = useRef({ x: 0, y: 0, k: 0.8 })
  const [namesBusy, setNamesBusy] = useState(false)
  const [namesError, setNamesError] = useState(null)
  const [trustWarning, setTrustWarning] = useState(null)
  const [rescanning, setRescanning] = useState(false)
  const [rescanError, setRescanError] = useState(null)
  const [copied, setCopied] = useState(false)
  const [summaries, setSummaries] = useState({})
  const [descriptions, setDescriptions] = useState({})
  const [descBusy, setDescBusy] = useState({})
  const [size, setSize] = useState({ width: 0, height: 0 })

  const build = builds[repo] || EMPTY_BUILD
  const buildScope = build.scope || []
  const buildHint = build.hint || ''
  const buildKey = buildScope.join(',')
  const cardOpen = !!selectedId

  // ---- данные
  const { data: graph, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: [ID, 'graph', repo, buildKey],
    queryFn: () => ctxRest(repo, false, buildScope),
    enabled: !!repo,
    staleTime: 30_000,
    retry: 1,
  })
  const { data: modelsData } = useQuery({
    queryKey: [ID, 'models'], queryFn: () => ctxModels(), staleTime: 300_000, retry: 1,
  })
  const [llmSel, setLlmSel] = useState(() => readJson('skill-tree:llm', null))
  const providers = modelsData?.providers || []
  let sessionModel = ''
  try { sessionModel = host.state?.model?.get?.() || '' } catch { sessionModel = '' }
  const sessionRow = providers.find((p) => (p.models || []).includes(sessionModel))
  const providerId = llmSel?.provider || sessionRow?.id || modelsData?.current?.provider || providers[0]?.id || ''
  const providerRowSel = providers.find((p) => p.id === providerId)
  const modelId = llmSel?.model
    || ((sessionRow && providerId === sessionRow.id)
      ? sessionModel
      : (modelsData?.current?.model || providerRowSel?.models?.[0] || ''))
  const llm = { provider: providerId || null, model: modelId || null, hint: buildHint, dirs: buildScope }
  const saveLlm = (next) => {
    const clean = { provider: next.provider, model: next.model || '' }
    setLlmSel(clean)
    writeJson('skill-tree:llm', clean)
  }

  const model = useMemo(() => buildModel(graph), [graph])
  const httpLinks = useMemo(() => {
    const out = []
    const byName = new Map()
    for (const n of graph?.nodes || []) if (n.kind === 'service') byName.set(n.id, n.name)
    for (const e of graph?.edges || []) {
      if (e.kind !== 'http') continue
      const a = byName.get(e.from)
      const b = byName.get(e.to)
      if (a && b) out.push({ from: a, to: b, via: e.via || 'HTTP' })
    }
    return out
  }, [graph])

  const focusSafe = model.byId.has(focusId) ? focusId : 'root'
  const layout = useMemo(() => layoutGalaxy(model, childCache.current), [model])

  useEffect(() => {
    const el = mapWrapRef.current
    if (!el) return undefined
    const update = () => {
      const r = el.getBoundingClientRect()
      setSize({ width: Math.round(r.width), height: Math.round(r.height) })
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // камера: жест ставит мгновенно, навигация — плавно, кадр в кадр
  // камера: жест меняет её напрямую (без React), программа — через состояние + CSS-переход
  const applyCam = useCallback((updater) => {
    const next = typeof updater === 'function' ? updater(camLive.current) : updater
    camLive.current = next
    setCam(next)
  }, [])

  const nodeById = useMemo(() => {
    const m = new Map()
    for (const n of layout.nodes) m.set(n.view.id, n)
    return m
  }, [layout])

  // «проваливание» = полёт камеры к ветке, содержимое карты не меняется
  const flyTo = useCallback((viewId, zoom) => {
    if (viewId === 'root' || !viewId) { fit(); return }
    const node = nodeById.get(viewId)
    if (!node) return
    const reserve = cardOpen ? CARD_W : 0
    const k = clamp(zoom || Math.max(camLive.current.k * 1.25, 0.85), 0.05, 3.2)
    applyCam({
      x: (size.width - reserve) / 2 - node.x * k,
      y: size.height / 2 - node.y * k,
      k,
    })
  }, [nodeById, size, cardOpen, applyCam])

  const fit = useCallback((reserve) => {
    const r = reserve === undefined ? (cardOpen ? CARD_W : 0) : reserve
    if (size.width <= 0 || size.height <= 0) return
    const target = fitCam(layout.bounds, size, r)
    applyCam(target)
    // подписи живут в мировых единицах: при этом зуме они ровно 11px на экране
    setUnit(1 / Math.max(0.12, target.k))
  }, [layout, size, cardOpen, applyCam])

  const fitKey = `${repo}|${buildKey}|${focusSafe}|${page}|${size.width}x${size.height}|`
    + `${layout.nodes.length}|${Math.round(layout.bounds.maxX - layout.bounds.minX)}`
  useEffect(() => {
    if (size.width <= 0 || size.height <= 0) return
    if (lastFit.current === fitKey) return
    lastFit.current = fitKey
    fit()
  }, [fitKey, fit, size.width, size.height])

  // карточка открылась/закрылась — пересчитываем вписывание, а не сдвигаем камеру
  useEffect(() => {
    const was = prevSel.current
    prevSel.current = selectedId
    if (!!was !== !!selectedId) fit()
  }, [selectedId, fit])

  // ---- сброс при смене репозитория/среза
  useEffect(() => {
    childCache.current.clear()
    inflight.current.clear()
    descInflight.current.clear()
    descRequested.current.clear()
    setSummaries({})
    setDescriptions({})
    setDescBusy({})
    setSelectedId(null)
    setFocusId('root')
    setPage(0)
  }, [repo, buildKey])

  // ---- LLM
  const requestSummary = useCallback((moduleId, force = false) => {
    if (!moduleId || !repo || inflight.current.has(moduleId)) return
    const known = summaries[moduleId]
    if (!force && known && known.status !== 'error') return
    inflight.current.add(moduleId)
    setSummaries((s) => ({ ...s, [moduleId]: { status: 'loading' } }))
    ctxDescribe(repo, moduleId, llm)
      .then((res) => {
        setSummaries((s) => ({
          ...s,
          [moduleId]: { status: 'done', summary: res?.summary || '', endpoints_explained: res?.endpoints_explained || [] },
        }))
        if (res?.descriptions) setDescriptions((d) => ({ ...d, ...res.descriptions }))
        if (res?.trust_warning) setTrustWarning(res.trust_warning)
      })
      .catch((err) => setSummaries((s) => ({ ...s, [moduleId]: { status: 'error', error: String(err?.message || err) } })))
      .finally(() => inflight.current.delete(moduleId))
  }, [repo, llm.provider, llm.model, llm.hint])

  const requestDescriptions = useCallback((moduleId) => {
    if (!moduleId || !repo || descRequested.current.has(moduleId) || descInflight.current.has(moduleId)) return
    descRequested.current.add(moduleId)
    descInflight.current.add(moduleId)
    setDescBusy((b) => ({ ...b, [moduleId]: true }))
    ctxDescriptions(repo, moduleId, llm)
      .then((res) => {
        if (res?.descriptions) setDescriptions((d) => ({ ...d, ...res.descriptions }))
        if (res?.trust_warning) setTrustWarning(res.trust_warning)
      })
      .catch(() => { /* описания необязательны */ })
      .finally(() => {
        descInflight.current.delete(moduleId)
        setDescBusy((b) => ({ ...b, [moduleId]: false }))
      })
  }, [repo, llm.provider, llm.model, llm.hint])

  // ---- имена
  const runNames = useCallback(async () => {
    if (namesBusyRef.current || !repo) return
    namesBusyRef.current = true
    setNamesBusy(true)
    setNamesError(null)
    let errMsg = null
    try {
      for (let step = 0; step < 12; step++) {
        const res = await ctxNames(repo, llm, 120)
        if (res?.trust_warning) setTrustWarning(res.trust_warning)
        if (res?.names) {
          queryClient.setQueryData([ID, 'graph', repo, buildKey], (prev) => {
            if (!prev?.nodes) return prev
            return {
              ...prev,
              nodes: prev.nodes.map((nd) => {
                const nm = res.names[nd.id]
                return nm ? { ...nd, human_name: nm.human_name, role_badge: nm.role_badge || nd.role_badge } : nd
              }),
              meta: {
                ...prev.meta,
                names: { ...(prev.meta?.names || {}), missing: res.missing ?? prev.meta?.names?.missing ?? 0 },
              },
            }
          })
        }
        const missing = res?.missing ?? 0
        const generated = res?.generated ?? 0
        if (!res?.names || missing <= 0 || generated <= 0) {
          if (missing > 0 && generated <= 0) errMsg = 'ИИ не вернул имена — проверьте провайдера, модель и ключ'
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
  }, [repo, buildKey, llm.provider, llm.model, llm.hint])

  const namesKey = `${repo}|${llm.provider}|${llm.model}|${buildKey}|${buildHint}`
  useEffect(() => {
    const missing = graph?.meta?.names?.missing
    if (!missing || missing <= 0 || namesBusy) return
    if (namesAutoDone.current.has(namesKey)) return
    namesAutoDone.current.add(namesKey)
    runNames()
  }, [graph?.meta?.names?.missing, namesKey, namesBusy, runNames])

  useEffect(() => {
    if (buildTick > 0) {
      namesAutoDone.current.delete(namesKey)
      runNames()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buildTick])

  // ---- живое обновление
  const { data: watch } = useQuery({
    queryKey: [ID, 'watch', repo], queryFn: () => ctxWatch(repo),
    refetchInterval: 5000, enabled: !!repo, retry: false,
  })
  const graphKey = graph?.meta?.key
  useEffect(() => {
    if (watch?.key && graphKey && watch.key !== graphKey) refetch()
  }, [watch?.key, graphKey, refetch])
  useEffect(() => {
    if (!ctxSocket) return undefined
    let stop = null
    try { stop = ctxSocket('/events', (frame) => { if (frame?.type === 'graph_changed') refetch() }) } catch { /* polling */ }
    return () => { try { if (typeof stop === 'function') stop() } catch { /* noop */ } }
  }, [refetch, repo])

  // ---- навигация
  const drillUp = useCallback(() => {
    const cur = selectedId ? model.byId.get(selectedId) : null
    const parent = cur?.parentId ? model.byId.get(cur.parentId) : null
    if (!parent) { setSelectedId(null); fit(); return }
    setSelectedId(parent.id)
    flyTo(parent.id)
  }, [model, selectedId, flyTo, fit])

  const reveal = useCallback((graphId) => {
    if (!graphId) return
    const gn = model.graphById.get(graphId)
    if (!gn) {
      const v = model.byId.get(graphId)
      if (v) { setFocusId(v.id); setSelectedId(v.id) }
      return
    }
    const modId = gn.kind === 'module' ? gn.id : model.moduleOf.get(gn.id)
    const target = gn.kind === 'module' ? modId : gn.id
    setSelectedId(target)
    flyTo(gn.kind === 'service' ? gn.id : (modId || gn.id))
    if (modId) {
      requestSummary(modId)
      requestDescriptions(modId)
    }
  }, [model, requestSummary, requestDescriptions])

  const selectNode = useCallback((viewId, doDrill) => {
    if (!viewId) { setSelectedId(null); setCopied(false); return }
    setSelectedId(viewId)
    setCopied(false)
    const gn = model.graphById.get(viewId) || model.byId.get(viewId)?.node || null
    if (gn?.kind === 'module') {
      requestSummary(gn.id)
      requestDescriptions(gn.id)
    } else if (gn) {
      const mid = model.moduleOf.get(gn.id)
      if (mid) requestDescriptions(mid)
    }
  }, [model, requestSummary, requestDescriptions])

  // ---- поиск
  const query = search.trim().toLowerCase()
  const matches = useMemo(() => {
    if (!query) return null
    const out = new Set()
    for (const [id, v] of model.byId) {
      if (v.kind === 'root') continue
      const hay = `${v.label || ''} ${v.code || ''} ${v.human || ''} ${v.node?.name || ''} ${v.node?.path || ''} ${id}`.toLowerCase()
      if (hay.includes(query)) out.add(id)
    }
    for (const gn of model.graphById.values()) {
      if (!String(gn.name || '').toLowerCase().includes(query)) continue
      const mod = gn.kind === 'module' ? gn.id : model.moduleOf.get(gn.id)
      if (mod) out.add(mod)
    }
    return out
  }, [query, model])

  const results = useMemo(() => {
    if (!query || !matches) return []
    const list = []
    for (const id of matches) {
      const v = model.byId.get(id)
      if (!v) continue
      list.push({
        id,
        label: (nameMode === 'human' && v.human) ? v.human : (v.label || v.code || id),
        kind: v.kind, path: v.node?.path || v.code || '',
      })
    }
    list.sort((a, b) => a.label.localeCompare(b.label, 'ru'))
    return list.slice(0, 6)
  }, [query, matches, model, nameMode])

  // ---- выбранный узел: карточка + связи
  const selection = useMemo(() => {
    if (!selectedId) return null
    const view = model.byId.get(selectedId) || null
    const gn = model.graphById.get(selectedId) || view?.node || null
    if (!view && !gn) return null
    const labelOf = (nid) => {
      const n = model.graphById.get(nid)
      if (!n) return nid
      if (n.kind === 'module') {
        const v = model.byId.get(n.id)
        return (nameMode === 'human' && (n.human_name || v?.human)) || v?.label || n.name || nid
      }
      return n.name || nid
    }
    const target = gn?.id || selectedId
    const out = []
    const inc = []
    for (const e of graph?.edges || []) {
      if (e.kind === 'http') continue
      if (e.from === target && e.to !== target) out.push({ other: e.to, kind: e.kind })
      else if (e.to === target && e.from !== target) inc.push({ other: e.from, kind: e.kind })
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
        id: c.id, count: c.count,
        kindLabel: [...c.kinds].map((k) => EDGE_KIND_LABEL[k] || k).join(' · '),
        label: labelOf(c.id),
      })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'ru'))
    }
    const outList = collect(out)
    const incList = collect(inc)
    const http = gn?.kind === 'service' ? {
      out: (graph?.edges || []).filter((e) => e.kind === 'http' && e.from === target)
        .map((e) => ({ id: e.to, via: e.via || 'HTTP', label: model.graphById.get(e.to)?.name || e.to })),
      inc: (graph?.edges || []).filter((e) => e.kind === 'http' && e.to === target)
        .map((e) => ({ id: e.from, via: e.via || 'HTTP', label: model.graphById.get(e.from)?.name || e.from })),
    } : null
    return {
      view, graph: gn, conns: {
        out: outList.slice(0, 10), inc: incList.slice(0, 10),
        outTotal: outList.length, incTotal: incList.length,
      },
      http,
    }
  }, [selectedId, model, graph, nameMode])

  const relations = useMemo(() => {
    const target = selection?.graph?.id
    if (!target || !graph) return []
    const posOf = new Map()
    for (const n of layout.nodes) posOf.set(n.view.id, n)
    const acc = new Map()
    for (const e of graph.edges || []) {
      if (e.kind === 'http' || e.from === e.to) continue
      if (e.from !== target && e.to !== target) continue
      const other = e.from === target ? e.to : e.from
      const mod = model.moduleOf.get(other)
      let hit = mod ? posOf.get(mod) : null
      if (!hit && mod) {
        let cur = model.byId.get(mod)
        let guard = 0
        while (cur && guard++ < 30) {
          cur = cur.parentId ? model.byId.get(cur.parentId) : null
          if (cur && posOf.has(cur.id)) { hit = posOf.get(cur.id); break }
        }
      }
      if (!hit) continue
      const key = hit.view.id
      if (key === selectedId) continue
      acc.set(key, { to: hit, count: (acc.get(key)?.count || 0) + 1 })
    }
    return [...acc.values()]
  }, [selection, graph, model, layout, selectedId])

  // ---- клавиши
  useEffect(() => {
    const onKey = (e) => {
      const tag = String(e.target?.tagName || '').toLowerCase()
      const typing = tag === 'input' || tag === 'textarea' || tag === 'select'
      if (e.key === 'Escape') {
        if (typing) return
        setSelectedId(null)
        setCopied(false)
        return
      }
      if (typing) return
      if (e.key === 'Backspace') { e.preventDefault(); drillUp() }
      if (e.key === '/') { e.preventDefault(); searchRef.current?.focus() }
      if (e.key === 'f' || e.key === 'F') fit()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedId, drillUp, fit])

  const commitRepo = useCallback(() => {
    const clean = String(repoDraft || '').trim()
    if (!clean) { setRepoEditing(false); return }
    setRepo(clean)
    writeStr('skill-tree:repo', clean)
    setRepoEditing(false)
  }, [repoDraft])

  const rescan = useCallback(async () => {
    if (rescanning || !repo) return
    setRescanning(true)
    setRescanError(null)
    try {
      const fresh = await ctxRest(repo, true, buildScope)
      queryClient.setQueryData([ID, 'graph', repo, buildKey], fresh)
    } catch (err) {
      setRescanError(String(err?.message || err))
    } finally {
      setRescanning(false)
    }
  }, [repo, rescanning, buildScope, buildKey])

  const crumbs = useMemo(() => {
    const out = []
    let cur = model.byId.get(selectedId || focusSafe)
    let guard = 0
    while (cur && guard++ < 40) {
      out.unshift(cur)
      cur = cur.parentId ? model.byId.get(cur.parentId) : null
    }
    return out
  }, [model, focusSafe, selectedId])

  const namesInfo = graph?.meta?.names
  const namesTotal = namesInfo?.total || 0
  const namesMissing = namesInfo?.missing || 0
  const stats = graph?.meta?.stats || {}
  const banner = trustWarning || namesError || rescanError
  const scopeLabel = buildScope.length ? `${buildScope.length} кат.` : 'весь репо'

  return jsxs('div', {
    className: 'st-root',
    children: [
      jsx('style', { children: MAP_CSS }),

      jsxs('div', { className: 'st-bar', children: [
        jsx('span', { className: 'st-mark', title: t('paneTitle'), children: jsx(Codicon, { name: 'graph' }) }),

        repoEditing
          ? jsx('input', {
            className: 'st-input st-repo-input', autoFocus: true, value: repoDraft, spellCheck: false,
            placeholder: 'Путь к репозиторию',
            onChange: (e) => setRepoDraft(e.target.value),
            onBlur: commitRepo,
            onKeyDown: (e) => {
              if (e.key === 'Enter') { e.preventDefault(); commitRepo() }
              if (e.key === 'Escape') { setRepoDraft(repo); setRepoEditing(false) }
            },
          })
          : jsx('button', {
            type: 'button', className: 'st-repo', title: 'Сменить репозиторий',
            onClick: () => { setRepoDraft(repo); setRepoEditing(true) },
            children: [
              jsx('span', { className: 'st-repo-name', children: repo ? repo.split('/').filter(Boolean).pop() : 'выбрать репозиторий' }),
              jsx('span', { className: 'st-repo-edit', children: '✎' }),
            ],
          }),

        jsxs('div', { className: 'st-search', children: [
          jsx(Codicon, { name: 'search', className: 'st-search-icon' }),
          jsx('input', {
            ref: searchRef, className: 'st-input st-search-input', value: search, spellCheck: false,
            placeholder: 'Найти модуль или функцию…  /',
            onChange: (e) => { setSearch(e.target.value); setSearchOpen(true) },
            onFocus: () => setSearchOpen(true),
            onBlur: () => window.setTimeout(() => setSearchOpen(false), 140),
            onKeyDown: (e) => {
              if (e.key === 'Enter' && results[0]) {
                e.preventDefault()
                reveal(results[0].id)
                setSearchOpen(false)
              }
              if (e.key === 'Escape') { setSearch(''); setSearchOpen(false) }
            },
          }),
          (query && matches) ? jsx('span', { className: 'st-search-count', children: String(matches.size) }) : null,
          (searchOpen && query && !results.length) ? jsx('div', {
            className: 'st-results',
            children: jsx('div', { className: 'st-result-empty', children: 'ничего не найдено' }),
          }) : null,
          (searchOpen && query && results.length) ? jsx('div', {
            className: 'st-results',
            children: results.map((r) => jsxs('button', {
              type: 'button', className: 'st-result',
              onMouseDown: (e) => { e.preventDefault(); reveal(r.id); setSearchOpen(false) },
              children: [
                jsx('span', { className: 'st-result-kind', children: KIND_LABEL[r.kind] || '' }),
                jsx('span', { className: 'st-result-label', children: r.label }),
                r.path ? jsx('span', { className: 'st-result-path', children: r.path }) : null,
              ],
            }, r.id)),
          }) : null,
        ] }),

        jsxs('div', { className: 'st-seg', children: [
          jsx('button', {
            type: 'button', className: cn('st-seg-btn', nameMode === 'human' && 'is-on'),
            onClick: () => { setNameMode('human'); writeStr('skill-tree:nameMode', 'human') },
            title: 'Понятные имена из ИИ', children: 'имена',
          }),
          jsx('button', {
            type: 'button', className: cn('st-seg-btn', nameMode === 'code' && 'is-on'),
            onClick: () => { setNameMode('code'); writeStr('skill-tree:nameMode', 'code') },
            title: 'Имена файлов и пакетов как в коде', children: 'код',
          }),
        ] }),

        jsxs('button', {
          type: 'button', className: cn('st-chip', buildHint && 'st-chip-hint'),
          onClick: () => setBuildOpen(true),
          title: 'Каталоги, уточнение для ИИ и модель',
          children: [
            jsx('span', { children: '⚙' }),
            jsx('span', { children: scopeLabel }),
            buildHint ? jsx('span', { className: 'st-chip-dot', title: 'есть уточнение для ИИ' }) : null,
          ],
        }),
        jsx('button', {
          type: 'button', className: 'st-icon', onClick: rescan, disabled: rescanning,
          title: t('refresh'),
          children: rescanning ? jsx(GlyphSpinner, {}) : jsx(Codicon, { name: 'refresh' }),
        }),
      ] }),

      (banner || namesBusy || (namesTotal > 0 && namesMissing > 0)) ? jsxs('div', {
        className: cn('st-status', banner && 'is-warn'),
        children: [
          jsx('span', {
            className: 'st-status-text',
            children: banner || (namesBusy ? 'генерирую понятные имена…' : `имена: ${namesTotal - namesMissing} из ${namesTotal}`),
          }),
          namesBusy ? jsx(GlyphSpinner, {}) : null,
          (!namesBusy && namesMissing > 0) ? jsx('button', {
            type: 'button', className: 'st-mini',
            onClick: () => { namesAutoDone.current.delete(namesKey); runNames() },
            children: 'догенерировать',
          }) : null,
          jsx('button', {
            type: 'button', className: 'st-icon st-icon-sm',
            onClick: () => { setTrustWarning(null); setNamesError(null); setRescanError(null) },
            title: 'Скрыть',
            children: '✕',
          }),
        ],
      }) : null,

      jsxs('div', {
        ref: mapWrapRef, className: cn('st-stage', cardOpen && 'is-with-card'),
        children: [
          !repo
            ? jsx('div', { className: 'st-center-msg', children: 'Укажите путь к репозиторию — карта построится сама.' })
            : isLoading
              ? jsxs('div', { className: 'st-center-msg', children: [jsx(GlyphSpinner, {}), jsx('span', { children: 'строю граф…' })] })
              : error
                ? jsx(ErrorState, { title: t('errorTitle'), description: String(error?.message || error) })
                : !graph?.nodes?.length
                  ? jsx(EmptyState, { title: t('emptyTitle'), description: t('emptyMessage') })
                  : jsx(StarMap, {
                    model, layout, selectedId,
                    onSelect: selectNode,
                    nameMode, cam, camLive, hover, setHover, matches, relations, httpLinks, unit,
                  }),

          crumbs.length > 1 ? jsx('div', {
            className: 'st-crumbs',
            children: crumbs.map((c, i) => jsxs('span', {
              className: 'st-crumb-wrap',
              children: [
                i ? jsx('span', { className: 'st-crumb-sep', children: '›' }) : null,
                jsx('button', {
                  type: 'button',
                  className: cn('st-crumb', i === crumbs.length - 1 && 'is-last'),
                  onClick: () => { selectNode(c.id); flyTo(c.id) },
                  children: c.label || c.code,
                }),
              ],
            }, c.id)),
          }) : null,

          jsxs('div', { className: 'st-controls', children: [
            jsx('button', {
              type: 'button', className: 'st-icon', title: 'Приблизить',
              onClick: () => applyCam((v) => ({ ...v, k: clamp(v.k * 1.25, ZOOM_MIN, ZOOM_MAX) })),
              children: '+',
            }),
            jsx('button', {
              type: 'button', className: 'st-icon', title: 'Отдалить',
              onClick: () => applyCam((v) => ({ ...v, k: clamp(v.k / 1.25, ZOOM_MIN, ZOOM_MAX) })),
              children: '−',
            }),
            jsx('button', {
              type: 'button', className: 'st-icon', title: 'Вписать в экран (F)',
              onClick: () => fit(), children: jsx(Codicon, { name: 'screen-full' }),
            }),
          ] }),

          model.services.length ? jsx(Overview, {
            model, focusId: selectedId || 'root',
            onPick: (id) => { selectNode(id); flyTo(id) },
          }) : null,

          (selection && cardOpen) ? jsx(NodeCard, {
            sel: selection, graph, model, nameMode,
            summary: selection.graph ? summaries[selection.graph.id] : null,
            descriptions,
            descBusy: selection.graph ? !!descBusy[model.moduleOf.get(selection.graph.id)] : false,
            onReveal: reveal,
            onDrill: (viewId) => { selectNode(viewId); flyTo(viewId) },
            onSelectNode: selectNode,
            onClose: () => { setSelectedId(null); setCopied(false) },
            onCopy: async (text) => {
              try {
                await navigator.clipboard.writeText(text || '')
                setCopied(true)
                window.setTimeout(() => setCopied(false), 1400)
              } catch { /* clipboard */ }
            },
            copied,
          }) : null,

          jsx('div', {
            className: 'st-foot',
            children: `${stats.services || model.services.length} сервисов · ${stats.module || 0} модулей · `
              + `${stats.nodes || 0} узлов · ${stats.edges || 0} связей · ${STAGE}`,
          }),
        ],
      }),

      buildOpen ? jsx(BuildDialog, {
        repo, scope: buildScope, hint: buildHint, llm,
        providers, providerRow: providerRowSel, onLlm: saveLlm,
        onClose: () => setBuildOpen(false),
        onApply: (next) => {
          const merged = { ...builds, [repo]: next }
          setBuilds(merged)
          writeJson('skill-tree:builds', merged)
          setBuildOpen(false)
          setBuildTick((n) => n + 1)
        },
      }) : null,
    ],
  })
}

// ---------------------------------------------------------------- стили

const MAP_CSS = `
.st-root { position:absolute; inset:0; display:flex; flex-direction:column; overflow:hidden;
  background: radial-gradient(120% 90% at 50% -10%, #0b1428 0%, #070c18 48%, #04060e 100%);
  color:${SKY.ink}; font: inherit; }
.st-root *, .st-root *::before, .st-root *::after { box-sizing:border-box; }

.st-bar { flex:0 0 auto; display:flex; align-items:center; gap:7px; padding:8px 10px;
  border-bottom:1px solid ${SKY.border}; background:rgba(7,11,22,.72); backdrop-filter:blur(12px); z-index:20; }
.st-mark { display:inline-flex; width:26px; height:26px; align-items:center; justify-content:center;
  border-radius:9px; border:1px solid ${SKY.border}; color:${SKY.gold}; background:rgba(244,220,164,.07); flex:0 0 auto; }
.st-repo { display:inline-flex; align-items:center; gap:6px; height:26px; max-width:230px; padding:0 10px;
  border-radius:999px; border:1px solid ${SKY.border}; background:rgba(255,255,255,.03);
  color:${SKY.ink2}; font-size:11.5px; cursor:pointer; flex:0 1 auto; }
.st-repo:hover { color:${SKY.ink}; border-color:rgba(244,220,164,.4); }
.st-repo-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.st-repo-edit { opacity:.5; font-size:10px; }
.st-input { height:26px; border-radius:999px; border:1px solid ${SKY.border}; background:rgba(255,255,255,.03);
  padding:0 11px; font-size:11.5px; color:${SKY.ink}; outline:none; min-width:0; font-family:inherit; }
.st-input:focus { border-color:rgba(244,220,164,.5); }
.st-repo-input { width:250px; flex:0 1 250px; }
.st-search { position:relative; flex:1 1 auto; min-width:90px; display:flex; align-items:center; }
.st-search-icon { position:absolute; left:9px; font-size:11px; color:${SKY.ink3}; pointer-events:none; display:inline-flex; }
.st-search-input { width:100%; padding-left:26px; padding-right:30px; }
.st-search-count { position:absolute; right:9px; font-size:10px; color:${SKY.ink4}; pointer-events:none; }
.st-results { position:absolute; top:32px; left:0; width:min(600px, 100%); z-index:40; padding:4px;
  border-radius:12px; border:1px solid ${SKY.border}; background:rgba(9,14,27,.98);
  box-shadow:0 18px 40px rgba(0,0,0,.55); display:flex; flex-direction:column; gap:1px; }
.st-result { display:flex; align-items:baseline; gap:7px; padding:5px 8px; border-radius:8px;
  background:transparent; border:0; color:${SKY.ink2}; font-size:11.5px; text-align:left; cursor:pointer; }
.st-result:hover { background:rgba(244,220,164,.09); color:${SKY.ink}; }
.st-result-kind { flex:0 0 auto; font-size:9px; text-transform:uppercase; letter-spacing:.06em; color:${SKY.ink4}; }
.st-result-label { flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.st-result-path { flex:0 1 42%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  font-family:ui-monospace,Monaco,monospace; font-size:9.5px; color:${SKY.ink4}; }
.st-result-empty { padding:7px 9px; font-size:11px; color:${SKY.ink4}; }

.st-seg { display:inline-flex; padding:2px; border-radius:999px; border:1px solid ${SKY.border};
  background:rgba(255,255,255,.03); flex:0 0 auto; }
.st-seg-btn { height:20px; padding:0 9px; border-radius:999px; border:0; background:transparent;
  color:${SKY.ink3}; font-size:10.5px; cursor:pointer; font-family:inherit; }
.st-seg-btn.is-on { background:rgba(244,220,164,.16); color:${SKY.gold}; }

.st-chip { display:inline-flex; align-items:center; gap:6px; height:26px; padding:0 11px; border-radius:999px;
  border:1px solid ${SKY.border}; background:rgba(255,255,255,.03); color:${SKY.ink2};
  font-size:11px; cursor:pointer; flex:0 0 auto; white-space:nowrap; font-family:inherit; }
.st-chip:hover { color:${SKY.ink}; border-color:rgba(244,220,164,.42); }
.st-chip-hint { border-color:rgba(244,220,164,.5); color:${SKY.gold}; }
.st-chip-dot { width:5px; height:5px; border-radius:50%; background:${SKY.gold}; box-shadow:0 0 7px ${SKY.gold}; }

.st-icon { display:inline-flex; align-items:center; justify-content:center; width:26px; height:26px;
  border-radius:9px; border:1px solid ${SKY.border}; background:rgba(255,255,255,.03);
  color:${SKY.ink2}; font-size:13px; line-height:1; cursor:pointer; flex:0 0 auto; font-family:inherit; }
.st-icon:hover { color:${SKY.ink}; border-color:rgba(244,220,164,.42); }
.st-icon:disabled { opacity:.5; cursor:default; }
.st-icon-sm { width:20px; height:20px; border-radius:7px; font-size:10px; }
.st-mini { height:22px; padding:0 9px; border-radius:999px; border:1px solid ${SKY.border};
  background:rgba(255,255,255,.03); color:${SKY.ink2}; font-size:10.5px; cursor:pointer;
  white-space:nowrap; font-family:inherit; }
.st-mini:hover { color:${SKY.ink}; border-color:rgba(244,220,164,.4); }
.st-primary { height:28px; padding:0 14px; border-radius:999px; border:0; background:${SKY.gold};
  color:#0a1020; font-size:11.5px; font-weight:600; cursor:pointer; font-family:inherit; }
.st-primary:hover { filter:brightness(1.06); }

.st-status { flex:0 0 auto; display:flex; align-items:center; gap:8px; padding:4px 12px;
  border-bottom:1px solid ${SKY.border}; background:rgba(9,14,27,.6); font-size:10.5px; color:${SKY.ink3}; }
.st-status.is-warn { background:rgba(242,166,143,.1); color:#f6c3b0; }
.st-status-text { flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

.st-stage { position:relative; flex:1 1 auto; min-height:0; overflow:hidden; }
.st-map { position:absolute; inset:0; }
.st-svg { display:block; width:100%; height:100%; cursor:grab; }
.st-svg.is-drag { cursor:grabbing; }
.st-scene { transform-origin:0 0; will-change:transform; }
.st-scene.is-fly { transition: transform 560ms cubic-bezier(.22,.75,.2,1); }
.st-node { cursor:pointer; }
.st-label { pointer-events:none; user-select:none; paint-order:stroke; stroke:#05080f; stroke-width:3px; stroke-linejoin:round; }
.st-sel { transform-box:fill-box; transform-origin:center; animation:st-sel 2.2s ease-out infinite; }
.st-orbit { transform-box:fill-box; transform-origin:center; animation:st-orbit 46s linear infinite; }
@keyframes st-orbit { from { transform:rotate(0deg) } to { transform:rotate(360deg) } }
@media (prefers-reduced-motion: reduce) { .st-orbit, .st-sel { animation:none } }
@keyframes st-sel { 0% { transform:scale(.94); opacity:.95 } 70% { transform:scale(1.35); opacity:0 } 100% { transform:scale(1.35); opacity:0 } }
.st-center-msg { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center;
  gap:8px; font-size:12px; color:${SKY.ink3}; text-align:center; padding:0 24px; }

.st-tip { position:absolute; z-index:30; max-width:250px; padding:7px 9px; border-radius:10px;
  border:1px solid ${SKY.border}; background:rgba(9,14,27,.97); box-shadow:0 12px 30px rgba(0,0,0,.5);
  pointer-events:none; }
.st-tip-head { display:flex; align-items:center; gap:5px; font-size:9px; text-transform:uppercase;
  letter-spacing:.07em; color:${SKY.ink4}; }
.st-tip-count { margin-left:auto; color:${SKY.ink3}; letter-spacing:0; }
.st-tip-title { margin-top:2px; font-size:12px; font-weight:600; color:${SKY.ink}; overflow:hidden; text-overflow:ellipsis; }
.st-tip-path, .st-tip-sig { margin-top:2px; font-family:ui-monospace,Monaco,monospace; font-size:9.5px;
  color:${SKY.ink3}; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.st-tip-hint { margin-top:4px; font-size:9.5px; color:${SKY.ink4}; }

.st-badge-count { position:absolute; left:50%; transform:translateX(-50%); bottom:10px; padding:3px 9px; border-radius:999px;
  border:1px solid ${SKY.border}; background:rgba(9,14,27,.7); font-size:9.5px; color:${SKY.ink3};
  pointer-events:none; letter-spacing:.02em; }

.st-crumbs { position:absolute; left:12px; top:10px; display:flex; align-items:center; flex-wrap:wrap;
  gap:2px; max-width:calc(100% - 230px); z-index:15; }
.st-stage.is-with-card .st-crumbs { max-width:calc(100% - ${CARD_W + 34}px); }
.st-stage.is-with-card .st-foot { max-width:calc(100% - ${CARD_W + 34}px); }
.st-crumb-wrap { display:inline-flex; align-items:center; gap:2px; }
.st-crumb-sep { color:${SKY.ink4}; font-size:11px; }
.st-crumb { border:0; background:transparent; color:${SKY.ink3}; font-size:11px; cursor:pointer;
  padding:2px 5px; border-radius:7px; max-width:210px; overflow:hidden; text-overflow:ellipsis;
  white-space:nowrap; font-family:inherit; }
.st-crumb:hover { color:${SKY.ink}; background:rgba(255,255,255,.05); }
.st-crumb.is-last { color:${SKY.gold}; }

.st-controls { position:absolute; right:12px; bottom:12px; display:flex; flex-direction:column; gap:5px; z-index:15; }
.st-controls .st-icon { width:28px; height:28px; background:rgba(9,14,27,.8); backdrop-filter:blur(6px); }

.st-overview { position:absolute; left:12px; bottom:12px; z-index:12; padding:5px 6px 4px;
  border-radius:13px; border:1px solid ${SKY.border}; background:rgba(9,14,27,.74);
  backdrop-filter:blur(10px); box-shadow:0 10px 30px rgba(0,0,0,.35); }
.st-overview-cap { margin-bottom:2px; font-size:8.5px; text-transform:uppercase; letter-spacing:.08em;
  color:${SKY.ink4}; }
.st-ov-dot { cursor:pointer; }
.st-ov-dot:hover circle { opacity:1; }
.st-dot { width:6px; height:6px; border-radius:50%; flex:0 0 auto; display:inline-block; }

.st-foot { position:absolute; right:12px; top:10px; font-size:9.5px; color:${SKY.ink4};
  pointer-events:none; max-width:46%; text-align:right; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

.st-card { position:absolute; top:8px; right:8px; bottom:8px; width:${CARD_W}px; z-index:25;
  display:flex; flex-direction:column; border-radius:16px; border:1px solid ${SKY.border};
  background:linear-gradient(180deg, rgba(12,18,34,.97), rgba(7,11,22,.97));
  box-shadow:-18px 0 50px rgba(0,0,0,.45), inset 0 1px 0 rgba(255,255,255,.04);
  backdrop-filter:blur(16px); overflow:hidden; }
.st-card-head { flex:0 0 auto; display:flex; align-items:flex-start; gap:8px; padding:11px 11px 9px;
  border-bottom:1px solid ${SKY.border}; }
.st-card-title-wrap { min-width:0; flex:1 1 auto; }
.st-card-kind { display:flex; align-items:center; gap:5px; font-size:9px; text-transform:uppercase;
  letter-spacing:.08em; color:${SKY.ink4}; }
.st-card-title { margin-top:3px; font-size:14px; font-weight:600; color:${SKY.ink};
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.st-card-code, .st-card-path { margin-top:1px; font-family:ui-monospace,Monaco,monospace; font-size:9.5px;
  color:${SKY.ink3}; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.st-card-path { color:${SKY.ink4}; }
.st-card-actions { display:flex; gap:4px; flex:0 0 auto; }
.st-card-actions .st-icon { width:22px; height:22px; border-radius:7px; font-size:11px; }
.st-card-body { flex:1 1 auto; min-height:0; overflow-y:auto; padding:10px 11px 14px;
  display:flex; flex-direction:column; gap:11px; scrollbar-width:thin; }
.st-card-body::-webkit-scrollbar { width:8px; }
.st-card-body::-webkit-scrollbar-thumb { background:rgba(150,175,230,.2); border-radius:8px; }
.st-expl { margin:0; font-size:11.5px; line-height:1.5; color:${SKY.ink2}; }
.st-sec { display:flex; flex-direction:column; gap:5px; }
.st-sec-h { display:flex; align-items:center; gap:6px; font-size:9px; text-transform:uppercase;
  letter-spacing:.08em; color:${SKY.ink4}; }
.st-sec-h > span:first-child { flex:1 1 auto; }
.st-text { margin:0; font-size:11.5px; line-height:1.55; color:${SKY.ink2}; }
.st-italic { margin:0; font-size:11px; color:${SKY.ink4}; font-style:italic; }
.st-muted { font-size:11px; color:${SKY.ink3}; }
.st-tiny { font-size:9.5px; color:${SKY.ink4}; }
.st-busy { display:flex; align-items:center; gap:6px; font-size:11px; color:${SKY.ink3}; }
.st-sig { margin:0; padding:6px 8px; border-radius:8px; background:rgba(255,255,255,.045);
  border:1px solid rgba(150,175,230,.1); font-family:ui-monospace,Monaco,monospace; font-size:9.5px;
  color:${SKY.ink2}; white-space:pre-wrap; word-break:break-word; }
.st-rows { display:flex; flex-direction:column; gap:1px; }
.st-row { display:flex; align-items:baseline; gap:6px; padding:3px 5px; border:0; border-radius:8px;
  background:transparent; color:${SKY.ink2}; font-size:11px; cursor:pointer; text-align:left; font-family:inherit; }
.st-row:hover { background:rgba(244,220,164,.08); color:${SKY.ink}; }
.st-row-arrow { flex:0 0 auto; color:${SKY.ink4}; font-size:10px; }
.st-row-label { flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.st-row-hint { flex:0 0 auto; font-size:9px; color:${SKY.ink4}; font-family:ui-monospace,Monaco,monospace; }
.st-eps { display:flex; flex-direction:column; gap:5px; }
.st-ep-line { display:flex; align-items:center; gap:6px; }
.st-method { padding:0 5px; border-radius:5px; border:1px solid; font-family:ui-monospace,Monaco,monospace;
  font-size:8.5px; font-weight:700; letter-spacing:.02em; }
.st-ep-path { font-family:ui-monospace,Monaco,monospace; font-size:10px; color:${SKY.ink2};
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.st-ep-desc { padding-left:2px; font-size:10.5px; line-height:1.4; color:${SKY.ink3}; }

.st-overlay { position:fixed; inset:0; z-index:60; display:flex; align-items:center; justify-content:center;
  padding:16px; background:rgba(3,5,12,.66); backdrop-filter:blur(3px); }
.st-dialog { display:flex; flex-direction:column; gap:9px; width:100%; max-width:540px; max-height:100%;
  padding:13px; border-radius:16px; border:1px solid ${SKY.border};
  background:linear-gradient(180deg, rgba(13,19,36,.99), rgba(7,11,22,.99));
  box-shadow:0 30px 80px rgba(0,0,0,.6); color:${SKY.ink}; }
.st-dialog-head { display:flex; align-items:center; gap:9px; }
.st-dialog-title { font-size:13.5px; font-weight:600; }
.st-dialog-repo { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  font-family:ui-monospace,Monaco,monospace; font-size:9.5px; color:${SKY.ink4}; }
.st-dialog-quick { display:flex; align-items:center; gap:6px; }
.st-dialog-summary { margin-left:auto; font-size:10px; color:${SKY.ink3}; }
.st-dialog-list { max-height:250px; overflow-y:auto; padding:4px; border-radius:11px;
  border:1px solid ${SKY.border}; background:rgba(255,255,255,.02); scrollbar-width:thin; }
.st-dir { display:flex; align-items:center; gap:7px; padding:2px 4px; border-radius:7px; }
.st-dir:hover { background:rgba(255,255,255,.04); }
.st-dir-arrow { width:13px; flex:0 0 auto; border:0; background:transparent; color:${SKY.ink4};
  font-size:10px; cursor:pointer; padding:0; }
.st-check { width:12px; height:12px; accent-color:${SKY.gold}; cursor:pointer; }
.st-dir-name { flex:1 1 auto; min-width:0; border:0; background:transparent; color:${SKY.ink2};
  font-size:11px; text-align:left; cursor:pointer; overflow:hidden; text-overflow:ellipsis;
  white-space:nowrap; font-family:inherit; }
.st-dir-name:hover { color:${SKY.ink}; }
.st-dir-count { flex:0 0 auto; font-size:9px; color:${SKY.ink4}; font-variant-numeric:tabular-nums; }
.st-dir-more { padding:2px 4px; font-size:9.5px; color:${SKY.ink4}; }
.st-dialog-empty, .st-dialog-error { padding:16px 12px; text-align:center; font-size:11px; color:${SKY.ink3}; }
.st-dialog-error { color:#f6c3b0; }
.st-dialog-hint { display:flex; flex-direction:column; gap:4px; }
.st-dialog-label { font-size:9px; text-transform:uppercase; letter-spacing:.08em; color:${SKY.ink4}; }
.st-textarea { width:100%; resize:vertical; min-height:56px; padding:7px 9px; border-radius:11px;
  border:1px solid ${SKY.border}; background:rgba(255,255,255,.03); color:${SKY.ink};
  font-size:11px; line-height:1.45; outline:none; font-family:inherit; }
.st-textarea:focus { border-color:rgba(244,220,164,.5); }
.st-dialog-note { font-size:9.5px; color:${SKY.ink4}; }
.st-dialog-llm { display:flex; align-items:center; gap:7px; flex-wrap:wrap; }
.st-select { height:24px; max-width:160px; padding:0 6px; border-radius:8px; border:1px solid ${SKY.border};
  background:rgba(255,255,255,.03); color:${SKY.ink2}; font-size:10.5px; outline:none; font-family:inherit; }
.st-select-wide { max-width:230px; }
.st-dialog-foot { display:flex; align-items:center; justify-content:flex-end; gap:7px; }
`

// ---------------------------------------------------------------- устойчивость

class TreeErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) { return { error } }

  render() {
    if (this.state.error) {
      return jsxs('div', {
        className: 'st-center-msg',
        children: [
          jsx('div', { children: 'Карта не смогла отрисоваться' }),
          jsx('div', { className: 'st-tiny', children: String(this.state.error?.message || this.state.error) }),
        ],
      })
    }
    return this.props.children
  }
}

// ---------------------------------------------------------------- ctx

let ctxRest = () => Promise.reject(new Error('ctx not ready'))
let ctxDirs = () => Promise.reject(new Error('ctx not ready'))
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
    ctxRest = (repo, force, dirs) => {
      const q = [`path=${encodeURIComponent(repo)}`]
      if (force) q.push('force=true')
      if (dirs && dirs.length) q.push(`dirs=${encodeURIComponent(dirs.join(','))}`)
      return ctx.rest(`/graph?${q.join('&')}`, { timeoutMs: 180_000 })
    }
    ctxDirs = (repo) => ctx.rest(`/dirs?path=${encodeURIComponent(repo)}`, { timeoutMs: 60_000 })
    ctxDescribe = (repo, moduleId, llm) => {
      const body = { path: repo, module_id: moduleId }
      if (llm?.provider) body.provider = llm.provider
      if (llm?.model) body.model = llm.model
      if (llm?.hint) body.hint = llm.hint
      return ctx.rest('/describe', { method: 'POST', body, timeoutMs: 300_000 })
    }
    ctxDescriptions = (repo, moduleId, llm) => {
      const body = { path: repo, module_id: moduleId }
      if (llm?.provider) body.provider = llm.provider
      if (llm?.model) body.model = llm.model
      if (llm?.hint) body.hint = llm.hint
      return ctx.rest('/descriptions', { method: 'POST', body, timeoutMs: 300_000 })
    }
    ctxWatch = (repo) => ctx.rest(`/watch?path=${encodeURIComponent(repo)}`, { timeoutMs: 20_000 })
    ctxModels = () => ctx.rest('/models', { timeoutMs: 30_000 })
    ctxNames = (repo, llm, limit) => {
      const body = { path: repo }
      if (limit) body.limit = limit
      if (llm?.provider) body.provider = llm.provider
      if (llm?.model) body.model = llm.model
      if (llm?.hint) body.hint = llm.hint
      if (llm?.dirs && llm.dirs.length) body.dirs = llm.dirs
      return ctx.rest('/names', { method: 'POST', body, timeoutMs: 900_000 })
    }
    try { ctxSocket = (p, cb) => ctx.socket(p, cb) } catch { ctxSocket = null }

    ctx.i18n.register({
      en: {
        nav: 'Project Tree',
        openCommand: 'Open project tree',
        paneTitle: 'Project Tree',
        refresh: 'Rescan repository',
        errorTitle: 'Failed to build the graph',
        emptyTitle: 'Empty graph',
        emptyMessage: 'Check the repository path',
      },
      ru: {
        nav: 'Дерево проекта',
        openCommand: 'Открыть дерево проекта',
        paneTitle: 'Дерево проекта',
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
          keywords: ['tree', 'graph', 'project', 'атлас', 'дерево', 'граф', 'проект', 'карта'],
          run: () => host.navigate('/skill-tree'),
        },
      },
    ])
  },
}
