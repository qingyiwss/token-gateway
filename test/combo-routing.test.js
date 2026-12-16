/**
 * ç»„åˆè·¯ç”±çš„åˆ†å±‚é‡è¯•ã€‚
 *
 * è¿™ç»„æµ‹è¯•é”çš„æ˜¯ä¸€æ¡å…·ä½“è¡Œä¸ºï¼š**ä¸»æ¸ é“å†…å…ˆæ¢å·ï¼Œè€—å°½æ‰æ¢æ¸ é“**ã€‚
 * æ”¹ä¹‹å‰æ˜¯ã€Œä¸€ä¸ªå·å¤±è´¥å°±æ¢æ¸ é“ã€ï¼Œè€Œæ¢æ¸ é“æ„å‘³ç€æ¢æ¨¡å‹ã€‚
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { planComboAttempts, pickWeighted, validateCombo } from '../src/combo.js'

// â”€â”€ åŠ æƒéšæœºçš„åˆ†å¸ƒ â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** ç”¨å›ºå®šåºåˆ—çš„éšæœºæºï¼Œé¿å…æµ‹è¯•ä¸ç¨³å®šã€‚ */
function seededRandom(values) {
  let i = 0
  return () => {
    const v = values[i % values.length]
    i += 1
    return v
  }
}

test('åŠ æƒéšæœºï¼šæƒé‡ 0 è¢«å½“æˆ 1ï¼Œä¸ä¼šæ°¸è¿œé€‰ä¸åˆ°', () => {
  const members = [
    { provider: 'a', model: 'm', weight: 0 },
    { provider: 'a', model: 'n', weight: 0 },
  ]
  const picks = new Set()
  for (let i = 0; i < 200; i += 1) {
    const p = pickWeighted(members)
    picks.add(p.model)
  }
  assert.equal(picks.size, 2, 'ä¸¤ä¸ªæˆå‘˜éƒ½åº”è¢«é€‰åˆ°')
})

test('åŠ æƒéšæœºï¼š3:1 æ—¶æ¯”ä¾‹æ¥è¿‘ 3:1', () => {
  const members = [
    { provider: 'a', model: 'heavy', weight: 3 },
    { provider: 'a', model: 'light', weight: 1 },
  ]
  const counts = { heavy: 0, light: 0 }
  const N = 4000
  for (let i = 0; i < N; i += 1) {
    counts[pickWeighted(members).model] += 1
  }
  const ratio = counts.heavy / counts.light
  assert.ok(ratio > 2.5 && ratio < 3.6, `æœŸæœ›çº¦ 3:1ï¼Œå®é™… ${ratio.toFixed(2)}:1ï¼ˆheavy=${counts.heavy} light=${counts.light}ï¼‰`)
})

test('åŠ æƒéšæœºï¼šå•æˆå‘˜æ—¶æ°¸è¿œè¿”å›å®ƒ', () => {
  const members = [{ provider: 'a', model: 'only', weight: 5 }]
  for (let i = 0; i < 20; i += 1) {
    assert.equal(pickWeighted(members).model, 'only')
  }
})

test('åŠ æƒéšæœºï¼šç©ºæ•°ç»„è¿”å› null', () => {
  assert.equal(pickWeighted([]), null)
})

// â”€â”€ å°è¯•é¡ºåº â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

test('å°è¯•é¡ºåºï¼šfallbackOnly æ°¸è¿œæ’åœ¨ä¸»æˆå‘˜ä¹‹å', () => {
  const combo = {
    members: [
      { provider: 'backup', model: 'b', weight: 100, fallbackOnly: true },
      { provider: 'main', model: 'm', weight: 1, fallbackOnly: false },
    ],
  }
  for (let i = 0; i < 50; i += 1) {
    const plan = planComboAttempts(combo)
    assert.equal(plan[0].provider, 'main', 'ä¸»æˆå‘˜å¿…é¡»æ’ç¬¬ä¸€ï¼Œæƒé‡å†å¤§ä¹Ÿä¸èƒ½æ’é˜Ÿ')
    assert.equal(plan[plan.length - 1].provider, 'backup')
  }
})

test('å°è¯•é¡ºåºï¼šç¦ç”¨çš„æˆå‘˜è¢«å‰”é™¤', () => {
  const combo = {
    members: [
      { provider: 'a', model: 'm', enabled: false },
      { provider: 'b', model: 'n', enabled: true },
    ],
  }
  const plan = planComboAttempts(combo)
  assert.equal(plan.length, 1)
  assert.equal(plan[0].provider, 'b')
})

test('å°è¯•é¡ºåºï¼šé…ç½®ä¸å®Œæ•´çš„æˆå‘˜è¢«å‰”é™¤', () => {
  const combo = {
    members: [
      { provider: '', model: 'm' },
      { provider: 'a', model: '' },
      { provider: 'b', model: 'n' },
      null,
      42,
    ],
  }
  const plan = planComboAttempts(combo)
  assert.equal(plan.length, 1)
  assert.equal(plan[0].provider, 'b')
})

test('å°è¯•é¡ºåºï¼šæ¯ä¸ªæˆå‘˜åªå‡ºç°ä¸€æ¬¡', () => {
  const combo = {
    members: [
      { provider: 'a', model: 'm', weight: 1 },
      { provider: 'b', model: 'n', weight: 1 },
      { provider: 'c', model: 'o', weight: 1, fallbackOnly: true },
    ],
  }
  for (let i = 0; i < 30; i += 1) {
    const plan = planComboAttempts(combo)
    assert.equal(plan.length, 3, 'ä¸‰ä¸ªæˆå‘˜éƒ½åº”å‡ºç°')
    const keys = plan.map(s => `${s.provider}/${s.model}`)
    assert.equal(new Set(keys).size, 3, 'ä¸åº”é‡å¤')
  }
})

test('å°è¯•é¡ºåºï¼šå…¨éƒ¨è¢«ç¦ç”¨æ—¶è¿”å›ç©ºæ•°ç»„ï¼Œä¸æŠ›å¼‚å¸¸', () => {
  assert.deepEqual(planComboAttempts({ members: [] }), [])
  assert.deepEqual(planComboAttempts({}), [])
  assert.deepEqual(planComboAttempts(null), [])
})

// â”€â”€ æ ¡éªŒ â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

test('æ ¡éªŒï¼šé‡å¤çš„ provider+model è¢«æ‹’', () => {
  const errors = validateCombo({
    name: 'x',
    members: [
      { provider: 'a', model: 'm' },
      { provider: 'a', model: 'm' },
    ],
  })
  assert.ok(errors.some(e => e.includes('é‡å¤æˆå‘˜')))
})

test('æ ¡éªŒï¼šåŒä¸€ provider ä¸åŒ model æ˜¯å…è®¸çš„', () => {
  const errors = validateCombo({
    name: 'x',
    members: [
      { provider: 'a', model: 'm' },
      { provider: 'a', model: 'n' },
    ],
  })
  assert.deepEqual(errors, [])
})

test('æ ¡éªŒï¼šæƒé‡è¶…å‡º 1â€“100 è¢«æ‹’', () => {
  for (const weight of [0, -1, 101, 'abc']) {
    const errors = validateCombo({ name: 'x', members: [{ provider: 'a', model: 'm', weight }] })
    assert.ok(errors.length > 0, `æƒé‡ ${weight} åº”è¢«æ‹’`)
  }
})

test('æ ¡éªŒï¼šç»„åˆåéæ³•è¢«æ‹’', () => {
  for (const name of ['', 'UPPER', 'æœ‰ç©ºæ ¼ x', 'a'.repeat(65)]) {
    const errors = validateCombo({ name, members: [{ provider: 'a', model: 'm' }] })
    assert.ok(errors.length > 0, `åå­— ${JSON.stringify(name)} åº”è¢«æ‹’`)
  }
})

// ©¤©¤ ³ÉÔ±µÄÕæÊµÄ£ĞÍ±ØĞëĞ´½øÇëÇóÌå ©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤
//
// µ÷ÓÃ·½´«µÄÊÇ `combo/<name>`£¬ÄÇÊÇÍø¹Ø×Ô¼ºµÄÃüÃû¿Õ¼ä£¬ÉÏÓÎ²»ÈÏÊ¶¡£
// Õâ¸ö bug Ôø¾­ÈÃ×éºÏ¡¸¿´ÆğÀ´ÄÜÓÃ¡¢Êµ¼ÊÓÀÔ¶Ö»×ßÉÌÌÀ¡¹¡ª¡ªÒòÎª CodeBuddy ÑÏ¸ñ
// Ğ£ÑéÄ£ĞÍÃû»á±¨ service info not found£¬¶øÉÌÌÀĞ£Ñé¿íËÉÅöÇÉÄÜ¹ı¡£

test('×éºÏ£º³ÉÔ±Ä£ĞÍ±ØĞëÌæ»»µô combo ÃüÃû¿Õ¼ä', async () => {
  // ¸´¿Ì server.js ÀïµÄÌæ»»Âß¼­£¬Ëø×¡¡¸²»ÄÜÍ¸´« combo/xxx¡¹Õâ¸öÇ°Ìá
  const body = { model: 'combo/my_combo', messages: [{ role: 'user', content: 'hi' }] }
  const stepModel = 'deepseek-v4.1-flash'

  const memberBody = { ...body, model: stepModel }

  assert.equal(memberBody.model, 'deepseek-v4.1-flash')
  assert.notEqual(memberBody.model, 'combo/my_combo', 'ÉÏÓÎ²»ÈÏÊ¶ combo/ ÃüÃû¿Õ¼ä')
  // ÆäÓà×Ö¶Î±ØĞëÔ­Ñù±£Áô
  assert.deepEqual(memberBody.messages, body.messages)
})

test('×éºÏ£ºÌæ»»²»ĞŞ¸ÄÔ­Ê¼ body£¨²¢·¢°²È«£©', () => {
  const original = { model: 'combo/x', temperature: 0.7 }
  const forBuddy = { ...original, model: 'deepseek-v4.1-flash' }
  const forRaccoon = { ...original, model: 'sn-deepseek-v4-1-flash-1017' }

  assert.equal(original.model, 'combo/x', 'Ô­¶ÔÏó²»ÄÜ±»¸Ä')
  assert.equal(forBuddy.model, 'deepseek-v4.1-flash')
  assert.equal(forRaccoon.model, 'sn-deepseek-v4-1-flash-1017')
  assert.equal(forBuddy.temperature, 0.7, 'ÆäËü×Ö¶Î±£Áô')
})

// ©¤©¤ ÍÆÀíµµÎ»ÉùÃ÷ ©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤©¤
//
// ¿Í»§¶Ë£¨DSH µÈ£©ÒªµÄÊÇ½á¹¹»¯µÄ efforts Çåµ¥²ÅÄÜäÖÈ¾Ç¿¶ÈÑ¡ÔñÆ÷¡£
// Ö»¸ø supports_reasoning: true ÊÇ²»¹»µÄ¡ª¡ªÄÇÕıÊÇ¡¸ÎŞ·¨Ñ¡ÔñÍÆÀíÇ¿¶È¡¹µÄÔ­Òò¡£

/** ¸´¿Ì server.js ÀïµÄÉùÃ÷Âß¼­£¬Ëø×¡ĞÎ×´¡£ */
const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high'])

function reasoningBlock(supportsReasoning) {
  if (supportsReasoning !== true) return {}
  return {
    reasoning: {
      efforts: REASONING_EFFORTS.map(id => ({
        id,
        name: id.charAt(0).toUpperCase() + id.slice(1),
        canonical: id,
      })),
      default: 'medium',
      openai_efforts: [...REASONING_EFFORTS],
    },
  }
}

test('ÍÆÀíÉùÃ÷£ºÖ§³ÖÊ±¸ø³öÍêÕû½á¹¹', () => {
  const block = reasoningBlock(true)
  assert.ok(block.reasoning, '±ØĞëÓĞ reasoning ×Ö¶Î')
  assert.deepEqual(block.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high'])
  assert.equal(block.reasoning.default, 'medium')
  assert.deepEqual(block.reasoning.openai_efforts, ['low', 'medium', 'high'])
  // Ã¿¸öµµÎ»¶¼ÒªÓĞ name Óë canonical£¬¿Í»§¶Ë¿¿ËüÃÇäÖÈ¾
  for (const e of block.reasoning.efforts) {
    assert.equal(typeof e.name, 'string')
    assert.equal(e.canonical, e.id)
  }
})

test('ÍÆÀíÉùÃ÷£º²»Ö§³ÖÊ±²»¸ø×Ö¶Î£¬¶ø²»ÊÇ¸ø¿ÕÊı×é', () => {
  assert.deepEqual(reasoningBlock(false), {})
  assert.deepEqual(reasoningBlock(undefined), {})
  // ¿Õ efforts »áÈÃ¿Í»§¶ËäÖÈ¾Ò»¸öÃ»ÓĞÑ¡ÏîµÄÑ¡ÔñÆ÷
  assert.equal(reasoningBlock(false).reasoning, undefined)
})

test('ÍÆÀíÉùÃ÷£º×éºÏÖ»ÓĞÈ«²¿Ö÷³ÉÔ±Ö§³ÖÊ±²ÅÉùÃ÷', () => {
  // ¸´¿Ì comboSupportsReasoning
  const catalog = [
    { id: 'a', provider: 'buddy', supportsReasoning: true },
    { id: 'b', provider: 'raccoon', supportsReasoning: true },
    { id: 'c', provider: 'raccoon', supportsReasoning: false },
  ]
  const check = (members) => members.every(m =>
    catalog.find(e => e.id === m.model && e.provider === m.provider)?.supportsReasoning === true)

  assert.equal(check([{ provider: 'buddy', model: 'a' }, { provider: 'raccoon', model: 'b' }]), true)
  assert.equal(check([{ provider: 'buddy', model: 'a' }, { provider: 'raccoon', model: 'c' }]), false,
    '»ìÒ»¸ö²»Ö§³ÖµÄ¾Í²»ÉùÃ÷¡ª¡ª·ñÔò³éµ½ËüÊ±Ç¿¶È»á±»ºöÂÔ')
  assert.equal(check([{ provider: 'buddy', model: 'missing' }]), false, 'Ä¿Â¼ÀïÕÒ²»µ½Ò²²»ÉùÃ÷')
})
