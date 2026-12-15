/* SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
 * Required Notice: Copyright (c) 2026 赛博老爸
 * WORKS 天工开物 flow wall adapted for Token Gateway admin.
 * Commercial use requires written authorization from cyberdaddyleo@outlook.com.
 */
(function () {
"use strict";
const GW_WORKS_CSS = "<style>\n/* Layout: 三栏作战大屏 —— 顶部正中是「总控卫星」，下方 8 台造型各异的织机（= 子 Agent）由牵引线挂在总控主环上，\n   向下吐出彩色光丝，汇入中部「织机光梁」的 7 个织位（织片 = 子任务），再由织位垂下的丝线在底部织造台上一针一针织出当前项目。\n   左栏机组阵列 + 执行代码，右栏织造项目 / 事件流 / 交付记录。左上标题、右上按钮与前几款同一套写法。\n   机械与织造台是原生 WebGL（不依赖 three.js），光丝画在 2D 画布上。深空单一深色。 */\n:host{\n  color-scheme:dark;\n  --bg:#04060a; --panel:rgba(8,11,17,.82); --card:rgba(5,8,12,.78);\n  --line:rgba(150,180,220,.13); --line-2:rgba(170,200,240,.28);\n  --fg:#dae2ee; --fg-2:#98a4b5; --fg-3:#5c6777;\n  --ice:#9cd0ff; --silk:#ffb98a; --ok:#86e3b6; --ink:#06080b;\n  --display:\"Syncopate\",\"Noto Sans SC\",system-ui,sans-serif;\n  --mono:\"JetBrains Mono\",\"Noto Sans SC\",\"PingFang SC\",ui-monospace,Menlo,monospace;\n  --cjk:\"Noto Sans SC\",\"PingFang SC\",\"Microsoft YaHei\",system-ui,sans-serif;\n}\n:host{display:block;height:100%;position:relative;overflow:hidden;background:var(--bg);color:var(--fg);font-family:var(--mono);-webkit-font-smoothing:antialiased}\n[hidden]{display:none!important}\n*{box-sizing:border-box}\n.gl{position:absolute;inset:0;width:100%;height:100%;display:block;cursor:grab;touch-action:none}\n.gl.drag{cursor:grabbing}\n.vig{position:absolute;inset:0;pointer-events:none;background:radial-gradient(ellipse 70% 80% at 50% 46%,transparent 56%,rgba(0,0,0,.55) 100%)}\n.fx{position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none}\n.nr{position:absolute;inset:0;pointer-events:none}\n.fit{position:absolute;inset:0;padding-left:max(16px,env(safe-area-inset-left,0px));padding-right:max(16px,env(safe-area-inset-right,0px));pointer-events:none}\n.fit-in{position:relative;width:100%;height:100%}\n.board{position:absolute;left:50%;top:50%;width:1920px;height:1080px;transform:translate(-50%,-50%) scale(var(--s,.5));pointer-events:none}\n.pe{pointer-events:auto}\n\n/* ---------- 左上标题（与 03–06 同款） ---------- */\n.topfade{position:absolute;left:-40px;top:0;width:900px;height:330px;background:radial-gradient(ellipse 700px 300px at 0 0,rgba(2,4,8,.92),rgba(2,4,8,.55) 55%,rgba(2,4,8,0) 85%)}\n.hd{position:absolute;left:24px;top:18px;width:max-content;text-shadow:0 0 6px var(--bg),0 0 14px var(--bg)}\n.eb{width:max-content;font-size:10px;letter-spacing:.26em;color:var(--fg-3);white-space:nowrap}\n.eb b{color:var(--ice);font-weight:500}\n.hd h1{margin:12px 0 0;font-family:var(--display);font-weight:700;font-size:44px;line-height:1.06;letter-spacing:.05em;color:var(--fg)}\n.hd h1 span{display:block;width:max-content;white-space:nowrap}\n.hd h1 .l1{display:flex;align-items:center;width:max-content}\n.hd h1 em{font-style:normal;font-family:var(--cjk);font-weight:900;font-size:36px;line-height:1;letter-spacing:.08em;margin-left:22px;text-shadow:none;background:linear-gradient(90deg,#b8dcff,#ffc29a);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;filter:drop-shadow(0 0 10px rgba(255,185,138,.3))}\n.sub{width:max-content;margin-top:12px;font-family:var(--cjk);font-size:14px;letter-spacing:.06em;color:var(--fg-2);white-space:nowrap}\n.sub2{width:max-content;margin-top:6px;font-size:10px;letter-spacing:.16em;color:var(--fg-3);white-space:nowrap}\n.sub2 b{color:var(--fg);font-weight:500;font-variant-numeric:tabular-nums}\n\n/* ---------- 右上按钮（与 03–06 同款） ---------- */\n.tools{position:absolute;right:24px;top:14px;display:flex;gap:6px}\nbutton.tb{font:500 11px/1 var(--mono);letter-spacing:.1em;color:var(--fg-2);background:rgba(6,9,14,.75);border:1px solid rgba(160,195,235,.3);padding:8px 11px;cursor:pointer;white-space:nowrap}\nbutton.tb b{color:var(--fg);font-weight:700;font-family:var(--cjk);margin-left:6px;letter-spacing:.04em}\nbutton.tb:hover{border-color:var(--ice);color:var(--fg)}\nbutton.tb:focus-visible{outline:1px solid var(--ice);outline-offset:2px}\n.strip{position:absolute;right:24px;top:52px;display:flex;gap:16px;font-size:9.5px;letter-spacing:.12em;color:var(--fg-3);white-space:nowrap}\n.strip b{color:var(--fg);font-weight:500;margin-left:5px;font-variant-numeric:tabular-nums}\n.strip .live::before{content:\"\";display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--ok);margin-right:6px;vertical-align:1px;box-shadow:0 0 6px var(--ok)}\n\n/* ---------- 框体 ---------- */\n.panel{position:relative;background:var(--panel);border:1px solid var(--line);min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden}\n.panel::before,.panel::after{content:\"\";position:absolute;width:9px;height:9px;pointer-events:none;border:1px solid var(--line-2);z-index:1}\n.panel::before{top:-1px;left:-1px;border-right:0;border-bottom:0}\n.panel::after{bottom:-1px;right:-1px;border-left:0;border-top:0}\n.ph{flex:none;display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:9px 12px 7px;border-bottom:1px solid var(--line);font-size:10px;letter-spacing:.14em;color:var(--fg-3);white-space:nowrap}\n.ph>span:first-child{color:var(--fg-2);overflow:hidden;text-overflow:ellipsis}\n.ph b{color:var(--fg);font-weight:500;margin-right:2px}\n.bar{display:block;height:4px;background:rgba(255,255,255,.06);position:relative;overflow:hidden}\n.bar i{position:absolute;left:0;top:0;bottom:0;width:0;background:var(--c,var(--ice));opacity:.7;transition:width .12s linear}\n\n/* 左：机组阵列 + 执行代码 */\n.col-l{position:absolute;left:24px;top:206px;bottom:36px;width:384px;display:flex;flex-direction:column;gap:12px}\n.swarm{flex:none;height:476px}\n.sws{flex:1;display:grid;grid-template-rows:repeat(8,minmax(0,1fr));gap:5px;padding:7px 11px 9px 10px;min-height:0}\n.sw{position:relative;display:grid;grid-template-columns:minmax(0,1fr) 92px;grid-template-rows:auto auto;column-gap:10px;align-content:center;padding:3px 8px 3px 10px;background:var(--card);border:1px solid rgba(160,190,220,.08);min-height:0;transition:border-color .45s,box-shadow .45s}\n.sw::before{content:\"\";position:absolute;left:0;top:0;bottom:0;width:2px;background:var(--c);opacity:.45;transition:opacity .4s}\n.sw-h{display:flex;align-items:baseline;gap:7px;font-size:9.5px;line-height:14px;white-space:nowrap;min-width:0}\n.sw-h .sid{color:var(--c);font-weight:700;letter-spacing:.06em}\n.sw-h .nm{color:var(--fg);letter-spacing:.05em}\n.sw-h .role{color:var(--fg-3);font-family:var(--cjk);font-size:9px}\n.sw-t{grid-column:1;font-family:var(--cjk);font-size:10.5px;line-height:15px;color:var(--fg-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.sw-r{grid-column:2;grid-row:1/3;display:flex;flex-direction:column;justify-content:center;gap:4px;min-width:0}\n.sw-tag{align-self:flex-end;font-size:8px;line-height:11px;letter-spacing:.12em;padding:0 5px;border:1px solid var(--line-2);color:var(--fg-3);font-family:var(--cjk);white-space:nowrap}\n.sw-m{display:grid;grid-template-columns:minmax(0,1fr) 30px;gap:5px;align-items:center;font-size:8.5px;color:var(--fg-2);font-variant-numeric:tabular-nums;text-align:right}\n.sw-g{display:flex;align-items:flex-end;gap:1px;height:9px}\n.sw-g i{flex:1;background:var(--c);opacity:.35;min-height:1px}\n.sw::after{content:\"\";position:absolute;right:-2px;top:18%;bottom:18%;width:2px;background:repeating-linear-gradient(to bottom,var(--c) 0 1px,transparent 1px 4px);opacity:.5;animation:lmtick .35s linear infinite}\n@keyframes lmtick{from{background-position:0 0}to{background-position:0 4px}}\n.sw.on{border-color:var(--c);box-shadow:inset 0 0 24px -12px var(--c)}\n.sw.on::before{opacity:1}\n.sw.on .sw-t{color:var(--fg)}\n.sw.on .sw-tag{color:var(--c);border-color:var(--c)}\n.sw.on .sw-g i{opacity:.75}\n.sw.done .sw-tag{color:var(--ice)}\n.codep{flex:1}\n.code{flex:1;margin:0;padding:6px 10px 6px 0;list-style:none;font:400 9.5px/13.5px var(--mono);color:#7f8b9a;overflow:hidden;min-height:0}\n.code.sc{-webkit-mask-image:linear-gradient(180deg,transparent 0,#000 30px);mask-image:linear-gradient(180deg,transparent 0,#000 30px)}\n.code li{white-space:pre;overflow:hidden;text-overflow:ellipsis}\n.code li::before{content:attr(data-n);display:inline-block;width:4ch;padding-right:12px;text-align:right;color:var(--fg-3);opacity:.75}\n.code li.hl{color:var(--fg);background:linear-gradient(90deg,rgba(156,208,255,.12),transparent 90%);box-shadow:inset 2px 0 0 var(--ice)}\n.code li.hl.hot{background:linear-gradient(90deg,rgba(255,185,138,.13),transparent 90%);box-shadow:inset 2px 0 0 var(--silk)}\n.code li.hl::before{color:var(--fg-2);opacity:1}\n.code li.cur::after{content:\"\\258C\";color:var(--ice);margin-left:1px;animation:lmblink 1s steps(1) infinite}\n.code li.cur.hot::after{color:var(--silk)}\n.code li.cur.tp::after{animation:none}\n@keyframes lmblink{50%{opacity:0}}\n.code .xk{color:#b9a6ff}\n.code .xf{color:var(--ice)}\n.code .xs{color:#e8c18f}\n.code .xn{color:#8fe3b9}\n.code .xc{color:#66727f;font-family:var(--cjk)}\n\n/* 中：总控机械 / 织机 / 织位 / 织造台 */\n.mid{position:absolute;left:432px;right:432px;top:0;bottom:0}\n.core-cap{position:absolute;left:50%;top:238px;transform:translate(-50%,-50%);font-size:9px;font-weight:500;letter-spacing:.34em;color:#f2f6ff;white-space:nowrap;text-shadow:0 0 4px #04060a,0 0 10px #04060a,0 0 18px #04060a;padding:3px 6px 3px calc(6px + .34em);background:rgba(4,6,10,.42);border:1px solid rgba(200,220,255,.18)}\n.core-sub{position:absolute;left:50%;top:18px;transform:translateX(-50%);display:flex;align-items:baseline;gap:10px;font-size:9px;letter-spacing:.2em;color:var(--fg-3);white-space:nowrap}\n.core-sub b{font-family:var(--cjk);font-size:11px;font-weight:500;letter-spacing:.14em;color:var(--fg-2)}\n.core-sub i{font-style:normal;color:var(--silk)}\n.ch{position:absolute;top:78px;display:flex;flex-direction:column;gap:6px;font-size:8.5px;letter-spacing:.16em;color:var(--fg-3);white-space:nowrap}\n.ch.l{right:calc(50% + 236px);text-align:right;align-items:flex-end}\n.ch.r{left:calc(50% + 236px)}\n.ch .kv b{display:block;font-size:17px;font-weight:400;letter-spacing:.02em;color:var(--fg);font-variant-numeric:tabular-nums;margin-top:2px}\n.ch .kv b small{font-size:10px;color:var(--fg-3);margin-left:3px}\n.slab{position:absolute;width:132px;padding:5px 8px 6px;background:rgba(5,8,12,.82);border:1px solid rgba(160,190,220,.14);font-size:8.5px;color:var(--fg-3);transition:border-color .4s,background .4s}\n.slab.l{left:6px}\n.slab.r{right:6px;text-align:right}\n.slab .h{display:flex;gap:6px;align-items:baseline;white-space:nowrap}\n.slab.r .h{justify-content:flex-end}\n.slab .h b{color:var(--c);font-weight:700;letter-spacing:.06em}\n.slab .h span{color:var(--fg-2);letter-spacing:.06em;overflow:hidden;text-overflow:ellipsis}\n.slab .t{margin-top:3px;font-family:var(--cjk);font-size:10px;color:var(--fg-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.slab .k{margin-top:2px;letter-spacing:.1em;white-space:nowrap;font-variant-numeric:tabular-nums}\n.slab.on{border-color:var(--c);background:rgba(8,12,18,.9)}\n.slab.on .t{color:var(--fg)}\n.slab.on .k{color:var(--c)}\n.loom{position:absolute;left:84px;right:84px;top:596px;height:74px;display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:8px}\n.lc{position:relative;display:flex;flex-direction:column;gap:3px;padding:5px 7px 6px;background:rgba(5,8,12,.84);border:1px solid rgba(160,190,220,.14);min-width:0;pointer-events:auto;cursor:pointer;font:inherit;color:inherit;text-align:left;transition:border-color .35s,background .35s,box-shadow .35s}\n.lc::before{content:\"\";position:absolute;left:-1px;right:-1px;top:-1px;height:2px;background:var(--c);opacity:.5}\n.lc-h{display:flex;justify-content:space-between;gap:4px;font-size:8px;letter-spacing:.1em;color:var(--fg-3);white-space:nowrap}\n.lc-h b{color:var(--c);font-weight:700}\n.lc-h span{overflow:hidden;text-overflow:ellipsis}\n.lc-t{font-family:var(--cjk);font-size:12px;color:var(--fg-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.lc-b{display:flex;align-items:center;gap:6px;font-size:8.5px;color:var(--fg-3);font-variant-numeric:tabular-nums}\n.lc-b .bar{flex:1;height:3px}\n.lc:hover{border-color:rgba(160,190,220,.35)}\n.lc:focus-visible{outline:1px solid var(--fg);outline-offset:2px}\n.lc.on{border-color:var(--c);background:rgba(10,14,20,.92);box-shadow:0 0 26px -12px var(--c),inset 0 0 18px -10px var(--c)}\n.lc.on .lc-t{color:var(--fg)}\n.lc.on::before{opacity:1}\n.lc.done .lc-t{color:var(--fg)}\n.lc.done .lc-b{color:var(--ice)}\n.lc.focus{border-color:var(--fg)}\n.lc.idle{opacity:.55}\n.hud-b{position:absolute;left:14px;right:14px;bottom:42px;display:flex;justify-content:space-between;align-items:flex-end;gap:20px}\n.eyebrow{font-size:9px;letter-spacing:.2em;color:var(--fg-3);margin-bottom:7px;white-space:nowrap}\n.eyebrow i{display:inline-block;width:6px;height:6px;background:var(--silk);margin-right:8px;vertical-align:1px;animation:lmpulse 1.2s infinite}\n.now-title{font-family:var(--cjk);font-size:28px;font-weight:700;letter-spacing:.02em;line-height:1.12;white-space:nowrap;text-shadow:0 0 12px var(--bg)}\n.now-sub{font-size:10px;color:var(--fg-2);margin-top:6px;letter-spacing:.04em;font-family:var(--cjk);white-space:nowrap}\n.hud-br{text-align:right}\n.big{font-family:var(--mono);font-size:44px;font-weight:400;line-height:1;font-variant-numeric:tabular-nums;color:var(--fg);letter-spacing:-.02em}\n.big small{font-size:16px;color:var(--fg-3);margin-left:4px}\n.cap{font-size:8.5px;letter-spacing:.18em;color:var(--fg-3);margin-top:6px;white-space:nowrap}\n.hint{position:absolute;left:50%;bottom:48px;transform:translateX(-50%);font-size:8.5px;letter-spacing:.14em;color:var(--fg-3);opacity:.7;white-space:nowrap}\n@keyframes lmpulse{0%,100%{opacity:1}50%{opacity:.3}}\n\n/* 右：织造项目 / 事件流 / 交付 */\n.col-r{position:absolute;right:24px;top:80px;bottom:36px;width:384px;display:flex;flex-direction:column;gap:12px}\n.proj{flex:none;height:548px}\n.pj{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 12px;padding:10px 12px 9px;border-bottom:1px solid var(--line)}\n.pj-id{font-size:9px;letter-spacing:.16em;color:var(--fg-3);white-space:nowrap}\n.pj-pct{font-size:9px;color:var(--fg-2);text-align:right;font-variant-numeric:tabular-nums;letter-spacing:.08em}\n.pj-t{grid-column:1/-1;font-family:var(--cjk);font-size:17px;font-weight:700;color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.pj-bar{grid-column:1/-1;height:3px;background:rgba(255,255,255,.07);position:relative;overflow:hidden;margin-top:2px}\n.pj-bar i{position:absolute;left:0;top:0;bottom:0;width:0;background:linear-gradient(90deg,var(--ice),var(--silk))}\n.steps{list-style:none;margin:0;padding:9px 12px 8px;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;border-bottom:1px solid var(--line)}\n.steps li{position:relative;display:flex;flex-direction:column;gap:1px;padding-bottom:6px;font-size:8px;color:var(--fg-3);letter-spacing:.1em;white-space:nowrap;transition:color .4s}\n.steps .sl{font-family:var(--cjk);font-size:12px;letter-spacing:.08em}\n.steps i{position:absolute;left:0;right:0;bottom:0;height:2px;background:rgba(160,190,220,.14)}\n.steps i::after{content:\"\";position:absolute;left:0;top:0;bottom:0;width:100%;background:var(--fg-2);transform-origin:left center;transform:scaleX(var(--p,0))}\n.steps li.done{color:var(--fg-2)}\n.steps li.on{color:var(--fg)}\n.steps li.on i::after{background:var(--ice);box-shadow:0 0 6px var(--ice)}\n.steps li.on.hot i::after{background:var(--silk);box-shadow:0 0 6px var(--silk)}\n.pm{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;padding:8px 12px 9px;border-bottom:1px solid var(--line)}\n.pm div{display:flex;flex-direction:column;gap:2px;min-width:0}\n.pm span{font-size:8px;letter-spacing:.12em;color:var(--fg-3);white-space:nowrap;font-family:var(--cjk)}\n.pm b{font-size:15px;font-weight:400;color:var(--fg);font-variant-numeric:tabular-nums;white-space:nowrap}\n.pm b small{font-size:9px;color:var(--fg-3);margin-left:2px}\n.secs{flex:1;display:flex;flex-direction:column;justify-content:space-evenly;padding:4px 12px 6px;min-height:0}\n.sr{display:grid;grid-template-columns:18px minmax(0,1fr) 74px 34px;gap:8px;align-items:center;padding:3px 0;font-size:9px;color:var(--fg-3);border-bottom:1px dashed rgba(160,190,220,.08);cursor:pointer;pointer-events:auto;background:none;border-left:0;border-right:0;border-top:0;font-family:inherit;text-align:left}\n.sr:last-child{border-bottom:0}\n.sr .i{color:var(--fg-3);font-variant-numeric:tabular-nums}\n.sr .n{display:flex;flex-direction:column;min-width:0}\n.sr .n b{font-family:var(--cjk);font-size:11.5px;font-weight:500;color:var(--fg-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.sr .n span{font-size:8.5px;color:var(--fg-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;letter-spacing:.06em}\n.sr .n span em{font-style:normal;color:var(--c)}\n.sr .bar{height:3px}\n.sr .p{text-align:right;color:var(--fg-2);font-variant-numeric:tabular-nums}\n.sr.on .n b{color:var(--fg)}\n.sr.on .p{color:var(--c)}\n.sr.done .p{color:var(--ice)}\n.sr.done .bar i{background:var(--ice)}\n.sr.focus .n b{color:var(--fg);text-decoration:underline;text-underline-offset:3px}\n.sr:focus-visible{outline:1px solid var(--fg);outline-offset:1px}\n.ev{flex:1}\n.heat{flex:1;position:relative;margin:9px 12px 8px;min-height:0}\n.heat canvas{position:absolute;inset:0;width:100%;height:100%;display:block}\n.log,.logs{flex:1;padding:6px 12px;font-size:9px;line-height:16.5px;overflow:hidden;color:var(--fg-3);min-height:0}\n.lr{display:grid;grid-template-columns:52px 62px minmax(0,1fr);gap:8px;white-space:nowrap}\n.lr .a{color:var(--c)}\n.lr .x{color:var(--fg-2);overflow:hidden;text-overflow:ellipsis;font-family:var(--cjk)}\n.lr.fresh .x{color:var(--fg)}\n.deliv{flex:none;height:150px}\n.dl{flex:1;display:flex;flex-direction:column;justify-content:space-evenly;padding:3px 12px 6px;font-size:9px}\n.dr{display:grid;grid-template-columns:38px 64px minmax(0,1fr) 38px;gap:9px;padding:3px 0;border-bottom:1px dashed rgba(160,190,220,.09);color:var(--fg-3);align-items:baseline;white-space:nowrap}\n.dr:last-child{border-bottom:0}\n.dr .t{color:var(--fg-2);font-family:var(--cjk);font-size:10.5px;overflow:hidden;text-overflow:ellipsis}\n.dr .d{text-align:right;font-variant-numeric:tabular-nums}\n.dr.new{animation:lmflash 2.2s ease-out}\n.dr.new .t{color:var(--fg)}\n@keyframes lmflash{0%{background:rgba(255,185,138,.18)}100%{background:transparent}}\n\n.sb{position:absolute;left:24px;right:24px;bottom:9px;display:flex;align-items:center;justify-content:center;gap:28px;font-size:9.5px;letter-spacing:.14em;color:var(--fg-3);white-space:nowrap;overflow:hidden}\n.sb b{color:var(--fg-2);font-weight:500;font-variant-numeric:tabular-nums}\n.sb .on::before{content:\"\";display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--ok);margin-right:7px;vertical-align:1px;box-shadow:0 0 6px var(--ok)}\n.sb .wm{font-family:var(--display);font-size:9px;letter-spacing:.3em;color:#3c4552}\n\n/* ---------- 窄屏 / 竖屏 ---------- */\n.mini{display:none;position:absolute;inset:0;flex-direction:column;justify-content:space-between;pointer-events:none;padding-block:10px}\n.narrow .board{display:none}\n.narrow .mini{display:flex}\n.m-top{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}\n.m-title{font-family:var(--display);font-weight:700;font-size:17px;letter-spacing:.05em;line-height:1.1;text-shadow:0 0 8px var(--bg)}\n.m-title i{display:block;font-style:normal;font-family:var(--cjk);font-weight:700;font-size:12px;color:var(--silk);letter-spacing:.12em;margin-top:5px}\n.m-btns{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:5px;max-width:210px}\n.m-btns .tb{padding:6px 8px;font-size:10px}\n.m-bot{background:linear-gradient(0deg,rgba(2,4,8,.92),rgba(2,4,8,.6) 70%,transparent);margin-inline:-16px;padding:24px 16px 0}\n.m-cap{font-family:var(--cjk);font-size:12px;color:var(--fg-2);text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.m-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;border-top:1px solid var(--line-2);padding-top:8px;margin-top:8px}\n.m-stats div{display:grid;gap:2px;min-width:0}\n.m-stats span{font-size:9px;letter-spacing:.12em;color:var(--fg-3);white-space:nowrap}\n.m-stats b{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--cjk)}\n.m-wm{margin-top:6px;font-family:var(--display);font-weight:400;font-size:8.5px;letter-spacing:.3em;color:#3c4552;text-align:center}\n.glfail{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);max-width:340px;text-align:center;font-family:var(--cjk);font-size:13px;line-height:1.7;color:var(--fg-2);border:1px solid var(--line-2);padding:14px 18px;background:rgba(5,8,12,.85)}\n@media (prefers-reduced-motion:reduce){.eyebrow i{animation:none}.dr.new{animation:none}.sw::after{animation:none}.bar i{transition:none}.code li.cur::after{animation:none}}\n</style>";
const GW_WORKS_HTML = "\n\n<canvas class=\"gl\" id=\"gl\" aria-label=\"天工开物：顶部总控卫星向 8 台织机下达任务，织机向下吐出彩色光丝汇入 7 个织位，再由织位垂下的丝线在底部织造台上织出当前项目。拖动旋转织造台，滚轮缩放，双击复位\"></canvas>\n<div class=\"vig\" aria-hidden=\"true\"></div>\n<canvas class=\"fx\" id=\"fx\" aria-hidden=\"true\"></canvas>\n<div class=\"nr\" id=\"nr\">\n<div class=\"fit\"><div class=\"fit-in\" id=\"fitIn\">\n <div class=\"board\" id=\"board\">\n  <div class=\"topfade\"></div>\n  <header class=\"hd\">\n   <div class=\"eb\">AGENT OPS · THEME <b>07</b> · ORBITAL BUILD</div>\n   <h1><span>HEAVEN</span><span class=\"l1\">WORKS<em>天工开物</em></span></h1>\n   <div class=\"sub\">总控卫星下令 · 8 台织机喷射光丝 · 项目在织造台上一滴一滴成形</div>\n   <div class=\"sub2\">真实请求 · 数据来自网关用量库 · <b id=\"clock\">--:--:--</b></div>\n  </header>\n  <div class=\"tools pe\">\n   <button class=\"tb\" type=\"button\" data-act=\"mode\">视角<b data-f=\"mode\">环绕</b></button>\n   <button class=\"tb\" type=\"button\" data-series-pick>主题</button>\n   <button class=\"tb\" type=\"button\" data-act=\"full\" data-f=\"full\">全屏</button>\n  </div>\n  <div class=\"strip\"><span class=\"live\">MASTER SAT</span><span>UNITS<b id=\"sSp\">8/8</b></span><span>今日成功<b id=\"sSilk\">0</b></span><span>今日积分<b id=\"sKnot\">0</b></span><span>FPS<b id=\"sFps\">60</b></span></div>\n\n  <aside class=\"col-l\" id=\"colL\">\n   <section class=\"panel swarm pe\">\n    <div class=\"ph\"><span><b>01</b> / 机组阵列 · LOOM UNITS</span><span id=\"swMeta\">8 ONLINE</span></div>\n    <div class=\"sws\" id=\"sws\"></div>\n   </section>\n   <section class=\"panel codep\">\n    <div class=\"ph\"><span><b>05</b> / 执行代码 · LOOM.PY</span><span id=\"codeMeta\">—</span></div>\n    <ol class=\"code\" id=\"code\" aria-label=\"织网脚本实时输出\"></ol>\n   </section>\n  </aside>\n\n  <main class=\"mid\" id=\"mid\">\n   <div class=\"core-cap\" id=\"coreCap\">LISTENING</div>\n   <div class=\"ch l\">\n    <div class=\"kv\">指令队列 · QUEUE<b id=\"cQ\">0</b></div>\n    <div class=\"kv\">心跳 · HEARTBEAT<b id=\"cHb\">0.82<small>Hz</small></b></div>\n   </div>\n   <div class=\"ch r\">\n    <div class=\"kv\">在线机组 · UNITS<b id=\"cSw\">8<small>/ 8</small></b></div>\n    <div class=\"kv\">丝线张力 · TENSION<b id=\"cTen\">0.00<small>kN</small></b></div>\n   </div>\n   <div class=\"core-sub\"><span>MASTER SAT</span><b>总控卫星</b><i id=\"coreSt\">待命</i></div>\n   <div id=\"slabs\"></div>\n   <div class=\"loom\" id=\"loom\"></div>\n  </main>\n\n  <aside class=\"col-r\" id=\"colR\">\n   <section class=\"panel proj pe\">\n    <div class=\"ph\"><span><b>02</b> / 织造项目 · PROJECT</span><span id=\"pjMeta\">07 SECTIONS</span></div>\n    <div class=\"pj\">\n     <div class=\"pj-id\" id=\"pjId\">—</div>\n     <div class=\"pj-pct\" id=\"pjPct\">0%</div>\n     <div class=\"pj-t\" id=\"pjT\">—</div>\n     <div class=\"pj-bar\"><i id=\"pjBar\"></i></div>\n    </div>\n    <ol class=\"steps\" id=\"steps\">\n     <li><span class=\"sn\">01 DISPATCH</span><span class=\"sl\">下达</span><i></i></li>\n     <li><span class=\"sn\">02 SPIN</span><span class=\"sl\">吐丝</span><i></i></li>\n     <li><span class=\"sn\">03 WEAVE</span><span class=\"sl\">织网</span><i></i></li>\n     <li><span class=\"sn\">04 VERIFY</span><span class=\"sl\">校验</span><i></i></li>\n     <li><span class=\"sn\">05 DELIVER</span><span class=\"sl\">交付</span><i></i></li>\n    </ol>\n    <div class=\"pm\">\n     <div><span>织造丝长</span><b id=\"mSilk\">0<small>m</small></b></div>\n     <div><span>织造结点</span><b id=\"mKnot\">0</b></div>\n     <div><span>织片</span><b id=\"mSec\">0/7</b></div>\n     <div><span>用时</span><b id=\"mEl\">00:00</b></div>\n    </div>\n    <div class=\"secs\" id=\"secs\"></div>\n   </section>\n   <section class=\"panel ev\">\n    <div class=\"ph\"><span><b>03</b> / 光丝活动 · SILK ACTIVITY</span><span>近 30s · 每格 2.5s</span></div>\n    <div class=\"heat\"><canvas id=\"heat\" aria-label=\"每台织机最近 30 秒的光丝喷射强度热力格\"></canvas></div>\n    <div class=\"logs\" id=\"log\" aria-label=\"实时请求事件流\"></div>\n   </section>\n   <section class=\"panel deliv\">\n    <div class=\"ph\"><span><b>04</b> / 交付记录 · DELIVERED</span><span id=\"delivMeta\">0 TOTAL</span></div>\n    <div class=\"dl\" id=\"dl\"></div>\n   </section>\n  </aside>\n\n  <footer class=\"sb\">\n   <span class=\"on\">SYSTEM ONLINE</span><span>今日成功 <b id=\"sbDel\">0</b></span><span>今日积分 <b id=\"sbSilk\">0</b></span><span>今日请求 <b id=\"sbKnot\">0</b></span><span>当前项目 <b id=\"sbJob\">—</b></span><span class=\"wm\">DEVELOPED BY @赛博老爸</span>\n  </footer>\n </div>\n\n <div class=\"mini\" id=\"mini\">\n  <div class=\"m-top\">\n   <div class=\"m-title\">HEAVEN WORKS<i>天工开物 · 实时流转</i></div>\n   <div class=\"m-btns pe\">\n    <button class=\"tb\" type=\"button\" data-act=\"mode\">视角<b data-f=\"mode\">环绕</b></button>\n    <button class=\"tb\" type=\"button\" data-series-pick>主题</button>\n   </div>\n  </div>\n  <div class=\"m-bot\">\n   <div class=\"m-cap\" id=\"mCap\">—</div>\n   <div class=\"m-stats\"><div><span>当前项目</span><b id=\"mJob\">—</b></div><div><span>织网进度</span><b id=\"mProg\">—</b></div><div><span>今日成功</span><b id=\"mDel\">0</b></div></div>\n   <div class=\"m-wm\">DEVELOPED BY @赛博老爸</div>\n  </div>\n </div>\n</div></div>\n</div>\n<div class=\"glfail\" id=\"glFail\" hidden>这台设备的浏览器没法显示 3D 画面（WebGL 不可用），面板数据照常在跑。换 Chrome / Edge 打开即可看到机械与织造台。</div>";
function mountLoom(host, SR, opts){
"use strict";
opts = opts || {};
var api = {};
var TAU = Math.PI * 2;
var RM = false;
try { RM = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}

/* =====================================================================
   1. 配置：8 台织机（= 子 Agent）与 6 个织造项目（织片 = 子任务）
   ===================================================================== */
var AGENTS = (opts && opts.agents && opts.agents.length) ? opts.agents.slice(0, 8) : [
  { id: "code_smith", role: "代码工程", c: "#8fe3b9", beat: ["单测 46/46 通过", "提交 diff +214", "重构 3 个模块", "类型检查通过"] },
  { id: "research",   role: "情报检索", c: "#8cc8ff", beat: ["行业报告 12 篇", "规范条文比对", "检索 38 个来源", "摘要 2.1k 字"] },
  { id: "builder",    role: "方案构建", c: "#f2b872", beat: ["方案草稿 v3", "排期表更新", "拆解 6 个步骤", "结构参数校准"] },
  { id: "review",     role: "审查评估", c: "#f0a6c4", beat: ["规则 18 条通过", "风险 2 项标记", "回归用例复核", "合规检查完成"] },
  { id: "data_ops",   role: "数据运维", c: "#72d4d0", beat: ["清洗 2.4k 行", "同步 3 张表", "索引重建完成", "延迟 42ms"] },
  { id: "designer",   role: "视觉设计", c: "#b9a6ff", beat: ["生成 4 版布局", "图标集 v2", "配色校准", "动效曲线导出"] },
  { id: "scout",      role: "外部侦测", c: "#d6df7c", beat: ["抓取 3 个站点", "新增线索 7 条", "舆情无异常", "接口探活正常"] },
  { id: "deploy",     role: "部署交付", c: "#ff9f8c", beat: ["镜像构建 #212", "灰度 5% → 20%", "回滚点已建立", "健康检查通过"] }
];

var AGI = {};
AGENTS.forEach(function (a, i) { AGI[a.id] = i; });

var JOBS = (opts && opts.jobs && opts.jobs.length ? opts.jobs : JOB_KINDS.slice(0, 5).map(function (k, i) {
  return { id: "FLOW-000" + (i + 1), title: "等待真实请求", kind: k, kindName: "FLOW 实时流转", check: AGENTS[i % AGENTS.length].id, secs: [] };
}));

/* =====================================================================
   2. 数学工具
   ===================================================================== */
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; var t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
var R = mulberry32(1);
function clamp(x, a, b) { return x < a ? a : (x > b ? b : x); }
function ease(t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); }
function easeIO(t) { t = clamp(t, 0, 1); return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
function mRotX(a) { var c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, s, 0, -s, c]; }
function mRotY(a) { var c = Math.cos(a), s = Math.sin(a); return [c, 0, -s, 0, 1, 0, s, 0, c]; }
function mMul(a, b) {
  var o = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (var col = 0; col < 3; col++) for (var row = 0; row < 3; row++)
    o[col * 3 + row] = a[row] * b[col * 3] + a[3 + row] * b[col * 3 + 1] + a[6 + row] * b[col * 3 + 2];
  return o;
}
function mApply(m, v) { return [m[0] * v[0] + m[3] * v[1] + m[6] * v[2], m[1] * v[0] + m[4] * v[1] + m[7] * v[2], m[2] * v[0] + m[5] * v[1] + m[8] * v[2]]; }

/* =====================================================================
   3. 织造模型：每个项目由若干「织片」组成，每个织片是一组折线（按织造先后排好），
      采样成一串点，点上记录「第几织片、在织片里的先后（0~1）」，着色器按进度一针一针织出来
   ===================================================================== */
function MB() { this.S = []; this.R = []; this.F = []; this.T = []; this.cur = null; this.ci = 0; }
MB.prototype.s = function (i, r) { while (this.S.length <= i) { this.S.push([]); this.F.push([]); this.T.push([]); } this.cur = this.S[i]; this.ci = i; if (r) this.R[i] = r; return this; };
/* 实体面：在当前织片里登记一个多边形面（扇形三角化），按织到这里时一起出现 */
MB.prototype.face = function (pts) { this.F[this.ci].push({ p: pts, after: this.cur.length }); return this; };
/* 两条等长折线之间铺一条实体带（看台、桥面这种） */
MB.prototype.strip = function (a, b) { this.T[this.ci].push({ a: a, b: b, after: this.cur.length }); return this; };
MB.prototype.pl = function (pts, closed) { var c = pts.slice(); if (closed) c.push(pts[0]); if (c.length > 1) this.cur.push(c); return this; };
MB.prototype.ln = function (a, b) { return this.pl([a, b]); };
MB.prototype.ring = function (cx, cy, cz, rx, rz, n, a0, a1) {
  var pts = [], i; a0 = a0 || 0; if (a1 === undefined) a1 = a0 + TAU;
  for (i = 0; i <= n; i++) { var a = a0 + (a1 - a0) * i / n; pts.push([cx + Math.cos(a) * rx, cy, cz + Math.sin(a) * rz]); }
  return this.pl(pts);
};
/* 竖直的圆：ax="z" 时在 x-y 平面（正对观众），ax="x" 时在 z-y 平面 */
MB.prototype.vring = function (cx, cy, cz, r, n, ax) {
  var pts = [], i;
  for (i = 0; i <= n; i++) { var a = i / n * TAU; pts.push(ax === "x" ? [cx, cy + Math.sin(a) * r, cz + Math.cos(a) * r] : [cx + Math.cos(a) * r, cy + Math.sin(a) * r, cz]); }
  return this.pl(pts);
};
MB.prototype.box = function (x0, y0, z0, x1, y1, z1) {
  this.pl([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], true);
  this.ln([x0, y0, z0], [x0, y1, z0]); this.ln([x1, y0, z0], [x1, y1, z0]); this.ln([x1, y0, z1], [x1, y1, z1]); this.ln([x0, y0, z1], [x0, y1, z1]);
  this.pl([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], true);
  var c = [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]];
  [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]].forEach(function (q) { this.face([c[q[0]], c[q[1]], c[q[2]], c[q[3]]]); }, this);
  return this;
};
/* 竖直矩形（x-y 平面，正对观众） */
MB.prototype.rect = function (x0, y0, x1, y1, z, solid) { this.pl([[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]], true); if (solid) this.face([[x0, y0, z - 0.004], [x1, y0, z - 0.004], [x1, y1, z - 0.004], [x0, y1, z - 0.004]]); return this; };
MB.prototype.curve = function (f, n) { var pts = [], i; for (i = 0; i <= n; i++) pts.push(f(i / n)); return this.pl(pts); };
/* 悬链（两点间下垂的线） */
MB.prototype.sag = function (a, b, s, n) {
  return this.curve(function (t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t - s * 4 * t * (1 - t), a[2] + (b[2] - a[2]) * t]; }, n || 40);
};
function oct(cx, y, cz, r, lift) {
  var pts = [], i;
  for (i = 0; i < 8; i++) { var a = (i + 0.5) / 8 * TAU; pts.push([cx + Math.cos(a) * r, y + (lift || 0), cz + Math.sin(a) * r]); }
  return pts;
}

var MODEL_DEFS = {
  bridge: function (m) {
    var X0 = -2.05, X1 = 2.05, TX = 1.0, H = 1.02, DY = 0.3, ZW = 0.15, LOW = DY + 0.12, x, z;
    function cableY(x) { var ax = Math.abs(x); if (ax <= TX) return LOW + (H - LOW) * (ax / TX) * (ax / TX); var t = (ax - TX) / (X1 - TX); return H + (DY + 0.02 - H) * t - 0.07 * Math.sin(Math.PI * t); }
    function tower(xc) {
      m.box(xc - 0.11, 0, -ZW - 0.09, xc + 0.11, 0.06, ZW + 0.09);
      [-ZW, ZW].forEach(function (zz) { m.ln([xc, 0.06, zz * 1.12], [xc, H, zz * 0.86]); m.ln([xc + 0.025, 0.06, zz * 1.12], [xc + 0.02, H, zz * 0.86]); });
      [DY - 0.03, 0.62, 0.95].forEach(function (y) { var k = 1.12 - (y / H) * 0.26; m.ln([xc, y, -ZW * k], [xc, y, ZW * k]); });
      m.ln([xc, 0.36, -ZW * 1.03], [xc, 0.6, ZW * 0.97]); m.ln([xc, 0.36, ZW * 1.03], [xc, 0.6, -ZW * 0.97]);
      m.ln([xc, 0.64, -ZW * 0.96], [xc, 0.93, ZW * 0.88]); m.ln([xc, 0.64, ZW * 0.96], [xc, 0.93, -ZW * 0.88]);
      m.box(xc - 0.035, H, -ZW - 0.02, xc + 0.035, H + 0.05, ZW + 0.02);
    }
    m.s(0, 0.026); tower(-TX);
    m.s(1, 0.026); tower(TX);
    m.s(2, 0.016);
    [-ZW * 0.86, ZW * 0.86].forEach(function (zz) { m.curve(function (t) { var xx = X0 + (X1 - X0) * t; return [xx, cableY(xx), zz]; }, 160); });
    m.s(3, 0.0055);
    for (x = -TX + 0.09; x < TX - 0.05; x += 0.085) [-ZW * 0.86, ZW * 0.86].forEach(function (zz) { m.ln([x, cableY(x), zz], [x, DY + 0.02, zz]); });
    for (x = X0 + 0.14; x < -TX - 0.05; x += 0.12) [-ZW * 0.86, ZW * 0.86].forEach(function (zz) { m.ln([x, cableY(x), zz], [x, DY + 0.02, zz]); m.ln([-x, cableY(-x), zz], [-x, DY + 0.02, zz]); });
    m.s(4, 0.011);
    [-ZW - 0.02, ZW + 0.02].forEach(function (zz) { m.ln([X0 - 0.05, DY, zz], [X1 + 0.05, DY, zz]); m.ln([X0 - 0.05, DY - 0.06, zz], [X1 + 0.05, DY - 0.06, zz]); });
    for (x = X0; x <= X1 + 0.001; x += 0.1) { m.ln([x, DY, -ZW - 0.02], [x, DY, ZW + 0.02]); [-ZW - 0.02, ZW + 0.02].forEach(function (zz) { m.ln([x, DY - 0.06, zz], [x + 0.05, DY, zz]); m.ln([x + 0.05, DY, zz], [x + 0.1, DY - 0.06, zz]); }); }
    m.ln([X0 - 0.05, DY + 0.005, 0], [X1 + 0.05, DY + 0.005, 0]);
    m.face([[X0 - 0.05, DY + 0.004, -ZW - 0.02], [X1 + 0.05, DY + 0.004, -ZW - 0.02], [X1 + 0.05, DY + 0.004, ZW + 0.02], [X0 - 0.05, DY + 0.004, ZW + 0.02]]);
    m.s(5, 0.016);
    [X0 - 0.12, X1 + 0.12].forEach(function (xa) { m.box(xa - 0.12, 0, -0.24, xa + 0.12, 0.3, 0.24); m.ln([xa - 0.12, 0.3, 0], [xa + 0.12, 0.3, 0]); });
    [-1.55, 1.55].forEach(function (xp) { [-ZW, ZW].forEach(function (zz) { m.ln([xp, 0, zz], [xp, DY - 0.06, zz]); }); m.ln([xp, DY - 0.06, -ZW], [xp, DY - 0.06, ZW]); m.box(xp - 0.05, 0, -ZW - 0.05, xp + 0.05, 0.04, ZW + 0.05); });
    m.s(6, 0.008);
    [-1.62, -1.25, -0.62, 0, 0.62, 1.25, 1.62].forEach(function (xs, i) {
      var y = DY + 0.09, zz = (i % 2 ? -1 : 1) * (ZW + 0.06), d = 0.032;
      m.pl([[xs - d, y, zz], [xs, y + d, zz], [xs + d, y, zz], [xs, y - d, zz]], true);
      m.ln([xs, DY, zz], [xs, y - d, zz]);
      m.ring(xs, y, zz, 0.07, 0.07, 24);
    });
    [-TX, TX].forEach(function (xt) { m.ring(xt, H + 0.09, 0, 0.06, 0.06, 20); m.ln([xt, H + 0.05, 0], [xt, H + 0.09, 0]); });
  },

  stadium: function (m) {
    var k, j, a;
    function tier(kk) { return { y: 0.04 + kk * 0.075, rx: 0.92 + kk * 0.115, rz: 0.52 + kk * 0.078 }; }
    m.s(0, 0.008);
    var rings = [];
    for (k = 0; k < 6; k++) { var tk = tier(k), rp = []; for (j = 0; j <= 120; j++) { a = j / 120 * TAU; rp.push([Math.cos(a) * tk.rx, tk.y, Math.sin(a) * tk.rz]); } rings.push(rp); m.pl(rp); if (k > 0) m.strip(rings[k - 1], rp); }
    for (j = 0; j < 28; j++) { a = j / 28 * TAU; var pts = []; for (k = 0; k < 6; k++) { var tq = tier(k); pts.push([Math.cos(a) * tq.rx, tq.y, Math.sin(a) * tq.rz]); } m.pl(pts); }
    function outer(aa) { return [Math.cos(aa) * 1.66, 0.6 + 0.07 * Math.cos(2 * aa), Math.sin(aa) * 1.06]; }
    function inner(aa) { return [Math.cos(aa) * 1.02, 0.66 + 0.05 * Math.cos(2 * aa), Math.sin(aa) * 0.62]; }
    function nestSide(east) {
      var N = 46, i, a0, p, q, mid;
      for (i = 0; i < N; i++) {
        a0 = i / N * TAU; if ((Math.cos(a0 + 0.3) >= 0) !== east) continue;
        [0.55, -0.55, 1.05].forEach(function (off) {
          p = outer(a0); q = inner(a0 + off);
          mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2 + 0.06, (p[2] + q[2]) / 2];
          m.curve(function (t) { var u = 1 - t; return [u * u * p[0] + 2 * u * t * mid[0] + t * t * q[0], u * u * p[1] + 2 * u * t * mid[1] + t * t * q[1], u * u * p[2] + 2 * u * t * mid[2] + t * t * q[2]]; }, 18);
        });
        if (i % 2 === 0) { p = outer(a0); m.ln([p[0] * 1.04, 0, p[2] * 1.04], p); }
      }
      m.curve(function (t) { return outer((east ? -Math.PI / 2 - 0.3 : Math.PI / 2 - 0.3) + t * Math.PI); }, 60);
      m.curve(function (t) { return inner((east ? -Math.PI / 2 - 0.3 : Math.PI / 2 - 0.3) + t * Math.PI); }, 50);
    }
    m.s(1, 0.0085); nestSide(true);
    m.s(2, 0.0085); nestSide(false);
    m.s(3, 0.006);
    m.pl([[-0.62, 0.006, -0.36], [0.62, 0.006, -0.36], [0.62, 0.006, 0.36], [-0.62, 0.006, 0.36]], true);
    m.ln([0, 0.006, -0.36], [0, 0.006, 0.36]); m.ring(0, 0.006, 0, 0.11, 0.11, 40);
    [-1, 1].forEach(function (sd) { m.pl([[sd * 0.62, 0.006, -0.17], [sd * 0.48, 0.006, -0.17], [sd * 0.48, 0.006, 0.17], [sd * 0.62, 0.006, 0.17]]); });
    m.ring(0, 0.004, 0, 0.82, 0.47, 100); m.ring(0, 0.004, 0, 0.88, 0.51, 100);
    m.face([[-0.62, 0.005, -0.36], [0.62, 0.005, -0.36], [0.62, 0.005, 0.36], [-0.62, 0.005, 0.36]]);
    m.s(4, 0.012);
    [[-1.95, -0.95], [1.95, -0.95], [1.95, 0.95], [-1.95, 0.95]].forEach(function (pp) {
      m.ln([pp[0] - 0.03, 0, pp[1]], [pp[0], 1.0, pp[1]]); m.ln([pp[0] + 0.03, 0, pp[1]], [pp[0], 1.0, pp[1]]);
      for (var y = 0.2; y < 0.95; y += 0.2) m.ln([pp[0] - 0.024 * (1 - y), y, pp[1]], [pp[0] + 0.024 * (1 - y), y + 0.1, pp[1]]);
      var hx = -pp[0] * 0.05, hz = -pp[1] * 0.05;
      m.box(pp[0] - 0.09 + hx, 1.0, pp[1] - 0.03 + hz, pp[0] + 0.09 + hx, 1.07, pp[1] + 0.03 + hz);
    });
    m.s(5, 0.01);
    [0, Math.PI / 2, Math.PI, Math.PI * 1.5].forEach(function (aa) {
      var cx = Math.cos(aa) * 1.78, cz = Math.sin(aa) * 1.14, w = 0.13;
      m.box(cx - w, 0, cz - 0.07, cx + w, 0.16, cz + 0.07);
      for (var g = -2; g <= 2; g++) m.ln([cx + g * 0.045, 0, cz + 0.07], [cx + g * 0.045, 0.09, cz + 0.07]);
    });
    m.s(6);
    [-1, 1].forEach(function (sd) {
      var zc = sd * -0.6, x0 = -0.3, x1 = 0.3, y0 = 0.4, y1 = 0.6;
      m.rect(x0, y0, x1, y1, zc, true);
      for (var gx = x0 + 0.06; gx < x1; gx += 0.06) m.ln([gx, y0, zc], [gx, y1, zc]);
      m.ln([x0, (y0 + y1) / 2, zc], [x1, (y0 + y1) / 2, zc]);
      m.ln([-0.2, y1, zc], [-0.2, 0.66, zc * 1.03]); m.ln([0.2, y1, zc], [0.2, 0.66, zc * 1.03]);
    });
  },

  web: function (m) {
    var zD = -0.3, X0 = -2.02, X1 = 0.58, Y0 = 0.06, Y1 = 1.08, i, x;
    m.s(0, 0.007);
    m.rect(X0, Y0, X1, Y1, zD, true); m.ln([X0, Y1 - 0.08, zD], [X1, Y1 - 0.08, zD]);
    for (i = 0; i < 3; i++) m.vring(X0 + 0.06 + i * 0.05, Y1 - 0.04, zD, 0.014, 16, "z");
    m.rect(X0 + 0.24, Y1 - 0.06, X0 + 1.4, Y1 - 0.02, zD);
    m.rect(X0 + 0.05, Y1 - 0.2, X0 + 0.22, Y1 - 0.12, zD);
    for (x = X0 + 1.3; x < X1 - 0.1; x += 0.2) m.ln([x, Y1 - 0.16, zD], [x + 0.12, Y1 - 0.16, zD]);
    m.ln([X0, Y1 - 0.24, zD], [X1, Y1 - 0.24, zD]);
    m.s(1);
    m.rect(X0 + 0.05, 0.6, X1 - 0.05, Y1 - 0.28, zD);
    m.ln([X0 + 0.14, 0.7, zD], [X0 + 0.8, 0.7, zD]); m.ln([X0 + 0.14, 0.72, zD], [X0 + 0.8, 0.72, zD]);
    m.ln([X0 + 0.14, 0.76, zD], [X0 + 1.0, 0.76, zD]); m.ln([X0 + 0.14, 0.78, zD], [X0 + 1.0, 0.78, zD]);
    m.ln([X0 + 0.14, 0.66, zD], [X0 + 0.6, 0.66, zD]);
    m.rect(X0 + 0.14, 0.615, X0 + 0.4, 0.645, zD);
    m.pl([[X0 + 1.25, 0.62, zD], [X0 + 1.55, 0.72, zD], [X0 + 1.7, 0.67, zD], [X0 + 2.0, 0.76, zD], [X0 + 2.2, 0.66, zD], [X1 - 0.08, 0.7, zD]]);
    m.vring(X0 + 1.9, 0.72, zD, 0.05, 24, "z");
    m.s(2);
    for (i = 0; i < 3; i++) {
      var cx0 = X0 + 0.08 + i * 0.83, cx1 = cx0 + 0.76;
      m.rect(cx0, 0.29, cx1, 0.55, zD); m.rect(cx0 + 0.03, 0.4, cx1 - 0.03, 0.52, zD);
      m.ln([cx0 + 0.03, 0.4, zD], [cx1 - 0.03, 0.52, zD]); m.ln([cx0 + 0.03, 0.52, zD], [cx1 - 0.03, 0.4, zD]);
      m.ln([cx0 + 0.04, 0.36, zD], [cx1 - 0.2, 0.36, zD]); m.ln([cx0 + 0.04, 0.33, zD], [cx1 - 0.35, 0.33, zD]);
    }
    m.s(3);
    m.ln([X0, 0.25, zD], [X1, 0.25, zD]);
    for (i = 0; i < 4; i++) { var fx = X0 + 0.1 + i * 0.6; m.ln([fx, 0.2, zD], [fx + 0.3, 0.2, zD]); m.ln([fx, 0.17, zD], [fx + 0.42, 0.17, zD]); m.ln([fx, 0.14, zD], [fx + 0.36, 0.14, zD]); m.ln([fx, 0.11, zD], [fx + 0.24, 0.11, zD]); }
    m.s(4);
    var tz = 0.18, tx0 = 0.82, tx1 = 1.6, ty0 = 0.06, ty1 = 0.98;
    m.rect(tx0, ty0, tx1, ty1, tz, true); m.rect(tx0 + 0.04, ty0 + 0.06, tx1 - 0.04, ty1 - 0.06, tz);
    m.vring((tx0 + tx1) / 2, ty0 + 0.03, tz, 0.012, 12, "z");
    m.rect(tx0 + 0.08, 0.68, tx1 - 0.08, 0.86, tz);
    m.ln([tx0 + 0.08, 0.86, tz], [tx1 - 0.08, 0.68, tz]);
    for (i = 0; i < 2; i++) { var ty = 0.38 - i * 0.22; m.rect(tx0 + 0.08, ty, tx0 + 0.36, ty + 0.18, tz); m.rect(tx0 + 0.42, ty, tx1 - 0.08, ty + 0.18, tz); }
    m.ln([tx0 + 0.08, 0.62, tz], [tx1 - 0.2, 0.62, tz]); m.ln([tx0 + 0.08, 0.59, tz], [tx1 - 0.3, 0.59, tz]);
    m.s(5);
    var pz = 0.48, px0 = 1.74, px1 = 2.16, py0 = 0.06, py1 = 0.84;
    m.rect(px0, py0, px1, py1, pz, true); m.rect(px0 + 0.025, py0 + 0.05, px1 - 0.025, py1 - 0.05, pz);
    m.ln([px0 + 0.15, py1 - 0.025, pz], [px1 - 0.15, py1 - 0.025, pz]);
    m.rect(px0 + 0.05, 0.56, px1 - 0.05, 0.74, pz); m.ln([px0 + 0.05, 0.74, pz], [px1 - 0.05, 0.56, pz]);
    for (i = 0; i < 5; i++) m.ln([px0 + 0.05, 0.5 - i * 0.065, pz], [px1 - 0.05 - (i % 2) * 0.1, 0.5 - i * 0.065, pz]);
    m.s(6);
    function arcP(a, b, h) { return function (t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t + h * 4 * t * (1 - t), a[2] + (b[2] - a[2]) * t]; }; }
    m.curve(arcP([X1, 0.7, zD], [tx0, 0.7, tz], 0.12), 30);
    m.curve(arcP([X1, 0.4, zD], [tx0, 0.4, tz], 0.08), 30);
    m.curve(arcP([tx1, 0.6, tz], [px0, 0.6, pz], 0.1), 24);
    m.curve(arcP([tx1, 0.3, tz], [px0, 0.3, pz], 0.06), 24);
    var hub = [0.95, 0.004, 0.82];
    m.ring(hub[0], hub[1], hub[2], 0.09, 0.09, 30); m.ring(hub[0], hub[1], hub[2], 0.05, 0.05, 24);
    [[-0.7, 0.004, zD + 0.04], [(tx0 + tx1) / 2, 0.004, tz + 0.04], [(px0 + px1) / 2, 0.004, pz + 0.04]].forEach(function (pp) { m.curve(arcP(pp, hub, 0.03), 26); });
  },

  drone: function (m) {
    var cy = 0.8, i, x;
    var hubs = [[0.48, 0.34], [-0.48, 0.34], [-0.48, -0.34], [0.48, -0.34]];
    m.s(0);
    m.box(-0.2, cy - 0.05, -0.13, 0.2, cy + 0.05, 0.13);
    m.pl([[-0.12, cy + 0.05, -0.08], [0, cy + 0.1, -0.06], [0.12, cy + 0.05, -0.08]]);
    m.pl([[-0.12, cy + 0.05, 0.08], [0, cy + 0.1, 0.06], [0.12, cy + 0.05, 0.08]]);
    hubs.forEach(function (h) { m.ln([h[0] * 0.38, cy, h[1] * 0.36], [h[0], cy + 0.02, h[1]]); m.ln([h[0] * 0.38, cy - 0.03, h[1] * 0.36], [h[0], cy - 0.01, h[1]]); });
    [-0.12, 0.12].forEach(function (sx) { m.ln([sx, cy - 0.05, -0.08], [sx * 1.3, cy - 0.2, -0.1]); m.ln([sx, cy - 0.05, 0.08], [sx * 1.3, cy - 0.2, 0.1]); m.ln([sx * 1.3, cy - 0.2, -0.2], [sx * 1.3, cy - 0.2, 0.2]); });
    m.s(1);
    hubs.forEach(function (h) {
      m.ring(h[0], cy + 0.05, h[1], 0.21, 0.21, 48); m.ring(h[0], cy + 0.052, h[1], 0.19, 0.19, 44);
      m.ring(h[0], cy + 0.01, h[1], 0.035, 0.035, 14); m.ring(h[0], cy + 0.045, h[1], 0.035, 0.035, 14);
      m.ln([h[0] - 0.2, cy + 0.05, h[1] + 0.02], [h[0] + 0.2, cy + 0.05, h[1] - 0.02]);
      m.ln([h[0] - 0.02, cy + 0.05, h[1] - 0.2], [h[0] + 0.02, cy + 0.05, h[1] + 0.2]);
    });
    m.s(2);
    m.ln([-0.04, cy - 0.05, 0.05], [-0.05, cy - 0.11, 0.05]); m.ln([0.04, cy - 0.05, 0.05], [0.05, cy - 0.11, 0.05]);
    m.box(-0.06, cy - 0.16, 0.0, 0.06, cy - 0.08, 0.09);
    m.vring(0, cy - 0.12, 0.09, 0.034, 20, "z"); m.vring(0, cy - 0.12, 0.09, 0.018, 14, "z");
    m.s(3);
    function pylon(px, pz) {
      var hb = 0.14, ht = 0.035, H = 0.96, lv = [0, 0.22, 0.44, 0.64, 0.8, H], q, k;
      function c(y, sx, sz) { var w = hb + (ht - hb) * (y / H); return [px + sx * w, y, pz + sz * w]; }
      [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (s) { m.ln(c(0, s[0], s[1]), c(H, s[0], s[1])); });
      for (k = 0; k < lv.length; k++) m.pl([c(lv[k], -1, -1), c(lv[k], 1, -1), c(lv[k], 1, 1), c(lv[k], -1, 1)], true);
      for (k = 0; k < lv.length - 1; k++) { m.ln(c(lv[k], -1, 1), c(lv[k + 1], 1, 1)); m.ln(c(lv[k], 1, 1), c(lv[k + 1], -1, 1)); m.ln(c(lv[k], -1, -1), c(lv[k + 1], -1, 1)); m.ln(c(lv[k], 1, -1), c(lv[k + 1], 1, 1)); }
      [0.8, 0.64].forEach(function (y) { q = y === 0.8 ? 0.36 : 0.28; m.ln([px, y, pz - q], [px, y, pz + q]); m.ln([px, y + 0.06, pz - 0.04], [px, y, pz - q]); m.ln([px, y + 0.06, pz + 0.04], [px, y, pz + q]); });
    }
    pylon(-1.55, -0.5); pylon(1.55, -0.5);
    m.s(4);
    [[0.8, -0.36], [0.8, 0.36], [0.64, -0.28], [0.64, 0.28]].forEach(function (w) {
      var y = w[0] - 0.02, z = -0.5 + w[1];
      m.sag([-2.3, y - 0.06, z], [-1.55, y, z], 0.04, 24);
      m.sag([-1.55, y, z], [1.55, y, z], 0.17, 90);
      m.sag([1.55, y, z], [2.3, y - 0.06, z], 0.04, 24);
    });
    m.s(5);
    var route = function (t) { var xx = -2.05 + 4.1 * t; return [xx, 1.02 + 0.06 * Math.sin(t * TAU * 1.5), 0.35 + 0.35 * Math.cos(t * TAU)]; };
    for (i = 0; i < 40; i++) { var t0 = i / 40, t1 = t0 + 0.6 / 40; m.curve(function (t) { return route(t0 + (t1 - t0) * t); }, 4); }
    for (i = 0; i <= 6; i++) { var wp = route(i / 6), d = 0.035; m.pl([[wp[0] - d, wp[1], wp[2]], [wp[0], wp[1] + d, wp[2]], [wp[0] + d, wp[1], wp[2]], [wp[0], wp[1] - d, wp[2]]], true); for (x = 0; x < 6; x++) m.ln([wp[0], wp[1] - 0.06 - x * 0.16, wp[2]], [wp[0], Math.max(0, wp[1] - 0.12 - x * 0.16), wp[2]]); }
    m.s(6);
    var lens = [0, cy - 0.12, 0.1], tgt = [[0.25, 0.86, -0.92], [0.75, 0.86, -0.92], [0.75, 0.62, -0.92], [0.25, 0.62, -0.92]];
    tgt.forEach(function (p) { m.ln(lens, [p[0], p[1], p[2] + 0.06]); });
    m.pl([[0.25, 0.86, -0.86], [0.75, 0.86, -0.86], [0.75, 0.62, -0.86], [0.25, 0.62, -0.86]], true);
    [[0.42, 0.79, 0.07], [0.6, 0.68, 0.05]].forEach(function (b) { var zc = -0.86; m.rect(b[0] - b[2], b[1] - b[2] * 0.7, b[0] + b[2], b[1] + b[2] * 0.7, zc); m.ln([b[0] - b[2] * 1.4, b[1], zc], [b[0] - b[2] * 0.6, b[1], zc]); m.ln([b[0] + b[2] * 0.6, b[1], zc], [b[0] + b[2] * 1.4, b[1], zc]); });
  },

  dc: function (m) {
    var i, y;
    function rack(xc, zc, face) {
      var w = 0.2, d = 0.19, H = 0.78;
      m.box(xc - w, 0, zc - d, xc + w, H, zc + d);
      var zf = zc + face * d;
      for (y = 0.08; y < H - 0.04; y += 0.055) m.ln([xc - w * 0.86, y, zf], [xc + w * 0.86, y, zf]);
      m.ln([xc + w * 0.9, 0.3, zf], [xc + w * 0.9, 0.5, zf]);
    }
    m.s(0); for (i = 0; i < 6; i++) rack(-1.38 + i * 0.46 + 0.0, -0.36, 1);
    m.s(1); for (i = 0; i < 6; i++) rack(-1.38 + i * 0.46 + 0.0, 0.36, -1);
    m.s(2);
    m.pl([[-1.65, 0.82, -0.17], [1.38 + 0.25, 0.82, -0.17], [1.63, 0.82, 0.17], [-1.65, 0.82, 0.17]], true);
    for (var gx = -1.65; gx <= 1.63; gx += 0.165) m.ln([gx, 0.82, -0.17], [gx, 0.82, 0.17]);
    [-1.66, 1.64].forEach(function (xe) { m.pl([[xe, 0, -0.17], [xe, 0.82, -0.17], [xe, 0.82, 0.17], [xe, 0, 0.17]]); m.ln([xe, 0, 0], [xe, 0.82, 0]); });
    m.s(3);
    [-0.36, 0.36].forEach(function (zc) {
      m.box(-1.7, 0.95, zc - 0.06, 1.7, 0.99, zc + 0.06);
      for (i = 0; i < 6; i++) { var xr = -1.38 + i * 0.46; m.ln([xr - 0.05, 0.95, zc], [xr - 0.05, 0.78, zc]); m.ln([xr + 0.05, 0.95, zc], [xr + 0.05, 0.78, zc]); }
    });
    m.box(-0.06, 0.97, -0.36, 0.06, 1.0, 0.36);
    m.s(4);
    [-2.02, 2.02].forEach(function (xc) {
      m.box(xc - 0.16, 0, -0.32, xc + 0.16, 0.86, 0.32);
      [0.62, 0.3].forEach(function (yy) { m.vring(xc + (xc > 0 ? -0.16 : 0.16), yy, -0.12, 0.09, 26, "x"); m.vring(xc + (xc > 0 ? -0.16 : 0.16), yy, 0.14, 0.09, 26, "x"); });
    });
    m.s(5);
    [-0.7, 0.7].forEach(function (xc) { m.box(xc - 0.3, 0, -1.02, xc + 0.3, 0.56, -0.78); for (y = 0.1; y < 0.5; y += 0.1) m.ln([xc - 0.26, y, -0.78], [xc + 0.26, y, -0.78]); });
    m.ln([-1.6, 0.005, -0.7], [1.6, 0.005, -0.7]);
    for (i = 0; i < 6; i++) { var xb = -1.38 + i * 0.46; m.ln([xb, 0.005, -0.7], [xb, 0.005, -0.55]); }
    m.s(6);
    for (i = 0; i < 6; i++) { [-0.36, 0.36].forEach(function (zc) { var xs = -1.38 + i * 0.46, yy = 0.86, d = 0.03; m.pl([[xs - d, yy, zc], [xs, yy + d, zc], [xs + d, yy, zc], [xs, yy - d, zc]], true); }); }
    [[-2.1, 1.0, 0.9], [2.1, 1.0, 0.9]].forEach(function (cam) {
      m.box(cam[0] - 0.05, cam[1] - 0.04, cam[2] - 0.04, cam[0] + 0.05, cam[1] + 0.04, cam[2] + 0.04);
      [[-0.9, 0.2, 0.0], [-0.9, 0.2, 0.6], [-0.4, 0.0, 0.3]].forEach(function (o) { var sx = cam[0] > 0 ? 1 : -1; m.ln(cam, [cam[0] + o[0] * sx, o[1], o[2]]); });
    });
  },

  pagoda: function (m) {
    var k;
    function tierY(kk) { return 0.16 + kk * 0.122; }
    function tierR(kk) { return 0.36 - kk * 0.033; }
    function tier(kk) {
      var y = tierY(kk), r = tierR(kk), hb = 0.075, re = r + 0.15;
      var a = oct(0, y, 0, r), b = oct(0, y + hb, 0, r), e = oct(0, y + hb + 0.02, 0, re), i;
      m.pl(a, true);
      for (i = 0; i < 8; i++) m.ln(a[i], b[i]);
      m.pl(b, true);
      m.strip(a.concat([a[0]]), b.concat([b[0]]));
      for (i = 0; i < 8; i++) { e[i][1] += 0.028; m.ln(b[i], e[i]); }
      var ePts = [];
      for (i = 0; i < 8; i++) { var p = e[i], q = e[(i + 1) % 8]; ePts.push(p); ePts.push([(p[0] + q[0]) / 2, p[1] - 0.03, (p[2] + q[2]) / 2]); }
      m.pl(ePts, true);
      m.face([[0, y + hb + 0.07, 0]].concat(ePts, [ePts[0]]));
      m.curve(function (t) { var aa = Math.PI / 2 - 0.22 + t * 0.44; return [Math.cos(aa) * r * 0.98, y + 0.02 + Math.sin(t * Math.PI) * 0.035, Math.sin(aa) * r * 0.98]; }, 10);
    }
    m.s(0, 0.012);
    m.pl(oct(0, 0, 0, 0.62), true); m.pl(oct(0, 0.05, 0, 0.62), true); m.pl(oct(0, 0.05, 0, 0.55), true); m.pl(oct(0, 0.1, 0, 0.55), true); m.pl(oct(0, 0.1, 0, 0.46), true); m.pl(oct(0, 0.16, 0, 0.46), true);
    var o1 = oct(0, 0, 0, 0.62), o2 = oct(0, 0.05, 0, 0.62);
    for (k = 0; k < 8; k++) m.ln(o1[k], o2[k]);
    [[0.05, 0.62], [0.1, 0.55], [0.16, 0.46]].forEach(function (st) { m.face([[0, st[0], 0]].concat(oct(0, st[0], 0, st[1]), [oct(0, st[0], 0, st[1])[0]])); });
    for (k = 0; k < 5; k++) { var sz = 0.62 + 0.06 * (5 - k), sy = k * 0.01; m.ln([-0.12, sy, sz], [0.12, sy, sz]); }
    m.s(1, 0.01); tier(0); tier(1);
    m.s(2, 0.01); tier(2); tier(3);
    m.s(3, 0.01); tier(4); tier(5); tier(6);
    m.s(4, 0.011);
    var top = tierY(6) + 0.13;
    m.ln([0, top - 0.04, 0], [0, 1.14, 0]);
    [0.0, 0.05, 0.09, 0.13, 0.17].forEach(function (dy, i) { m.ring(0, top + dy, 0, 0.055 - i * 0.008, 0.055 - i * 0.008, 20); });
    m.vring(0, 1.1, 0, 0.025, 16, "z"); m.vring(0, 1.1, 0, 0.025, 16, "x");
    m.s(5, 0.005);
    for (k = 0; k < 8; k++) {
      var a = (k + 0.5) / 8 * TAU, end = [Math.cos(a) * 0.62, 0.05, Math.sin(a) * 0.62], st = [0, 1.08, 0];
      m.curve(function (t) { return [st[0] + (end[0] - st[0]) * t, st[1] + (end[1] - st[1]) * t - 0.1 * Math.sin(Math.PI * t), st[2] + (end[2] - st[2]) * t]; }, 40);
    }
    m.s(6);
    var path = function (t) { var a = -0.4 + t * TAU * 0.92; var rr = 1.0 + 0.25 * Math.sin(a * 2.0); return [Math.cos(a) * rr * 1.45, 0.006, Math.sin(a) * rr * 0.8]; };
    for (k = 0; k < 46; k++) { var t0 = k / 46, t1 = t0 + 0.6 / 46; m.curve(function (t) { return path(t0 + (t1 - t0) * t); }, 4); }
    [0.12, 0.3, 0.5, 0.68, 0.86].forEach(function (tt) { var p = path(tt); m.ln([p[0], 0, p[2]], [p[0], 0.16, p[2]]); m.ring(p[0], 0.17, p[2], 0.022, 0.022, 12); });
    m.curve(function (t) { return [1.5 + (t - 0.5) * 0.5, 0.004 + 0.1 * Math.sin(Math.PI * t), -0.62]; }, 20);
    m.curve(function (t) { return [1.5 + (t - 0.5) * 0.5, 0.004 + 0.1 * Math.sin(Math.PI * t), -0.5]; }, 20);
  }
};

/* 折线 → 点串。step 越小越密；每个织片最多 MAXP 个点 */
function compileModel(m, step, maxP, scatter) {
  var pos = [], meta = [], idx = [], secStart = [], secCount = [], anchors = [], tops = [], s, c, i, j, ends = [], totals = [];
  var rr = mulberry32(911);
  for (s = 0; s < m.S.length; s++) {
    var chains = m.S[s], total = 0, lens = [], ce = [];
    for (c = 0; c < chains.length; c++) {
      var ch = chains[c], cl = [];
      for (i = 1; i < ch.length; i++) { var dx = ch[i][0] - ch[i - 1][0], dy = ch[i][1] - ch[i - 1][1], dz = ch[i][2] - ch[i - 1][2]; cl.push(Math.sqrt(dx * dx + dy * dy + dz * dz)); total += cl[cl.length - 1]; }
      lens.push(cl); ce.push(total);
    }
    ends.push(ce); totals.push(total);
    var st = Math.max(step, total / maxP), acc = 0, start = pos.length / 3, sum = [0, 0, 0], top = 0;
    for (c = 0; c < chains.length; c++) {
      var chn = chains[c], segL = lens[c], first = true, prev = -1;
      for (i = 1; i < chn.length; i++) {
        var a = chn[i - 1], b = chn[i], L0 = segL[i - 1], n = Math.max(1, Math.ceil(L0 / st));
        for (j = first ? 0 : 1; j <= n; j++) {
          var t = j / n, p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
          var id = pos.length / 3;
          pos.push(p[0], p[1], p[2]);
          meta.push(s, total > 0 ? (acc + L0 * t) / total : 0, rr(), 0);
          sum[0] += p[0]; sum[1] += p[1]; sum[2] += p[2]; if (p[1] > top) top = p[1];
          if (prev >= 0) idx.push(prev, id);
          prev = id;
        }
        first = false; acc += L0;
      }
    }
    var cnt = pos.length / 3 - start;
    secStart.push(start); secCount.push(cnt); tops.push(top);
    anchors.push(cnt ? [sum[0] / cnt, sum[1] / cnt, sum[2] / cnt] : [0, 0, 0]);
  }
  var nLine = pos.length / 3;
  /* 粒子化：线上的每个点再撒几颗散粒子；实体面（屏幕、机柜、屋面、看台）按面积撒满粒子 */
  if (scatter) {
    var k, base = nLine;
    for (k = 0; k < base; k++) {
      for (j = 0; j < scatter.n; j++) {
        var r1 = rr(), th = rr() * TAU, ph2 = Math.acos(2 * rr() - 1), rad = scatter.r * Math.pow(r1, 0.6);
        pos.push(pos[k * 3] + rad * Math.sin(ph2) * Math.cos(th), pos[k * 3 + 1] + rad * Math.cos(ph2), pos[k * 3 + 2] + rad * Math.sin(ph2) * Math.sin(th));
        meta.push(meta[k * 4], meta[k * 4 + 1], rr(), 2);
      }
    }
    var tri = function (sec, ord, A, B, C) {
      var ab = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], ac = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
      var cx = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
      var area = 0.5 * Math.sqrt(cx[0] * cx[0] + cx[1] * cx[1] + cx[2] * cx[2]), nn = Math.min(900, Math.round(area * scatter.fill));
      for (var q = 0; q < nn; q++) {
        var u = rr(), v = rr(); if (u + v > 1) { u = 1 - u; v = 1 - v; }
        pos.push(A[0] + ab[0] * u + ac[0] * v, A[1] + ab[1] * u + ac[1] * v, A[2] + ab[2] * u + ac[2] * v);
        meta.push(sec, Math.min(1, ord + rr() * 0.02), rr(), 3);
      }
    };
    for (s = 0; s < m.S.length; s++) {
      var tot = totals[s] || 1, E = ends[s];
      (m.F[s] || []).forEach(function (f) { var ord = f.after > 0 ? E[f.after - 1] / tot : 0; for (var q = 1; q < f.p.length - 1; q++) tri(s, ord, f.p[0], f.p[q], f.p[q + 1]); });
      (m.T[s] || []).forEach(function (stp) { var ord = stp.after > 0 ? E[stp.after - 1] / tot : 0; for (var q = 0; q < stp.a.length - 1; q++) { tri(s, ord, stp.a[q], stp.a[q + 1], stp.b[q + 1]); tri(s, ord, stp.a[q], stp.b[q + 1], stp.b[q]); } });
    }
  }
  return { pos: new Float32Array(pos), meta: new Float32Array(meta), idx: new Uint16Array(idx), n: pos.length / 3, nLine: nLine, ni: idx.length, secStart: secStart, secCount: secCount, anchors: anchors, tops: tops };
}

/* 织造台地面（参考视频）：半透明薄板上布满白色等高线 + 星点粒子；外框与刻度 */
function buildGround() {
  var m = new MB(), GX = 2.36, GZ = 1.2, i, j, k;
  m.s(0);
  m.pl([[-GX, 0, -GZ], [GX, 0, -GZ], [GX, 0, GZ], [-GX, 0, GZ]], true);
  for (i = -23; i <= 23; i++) { var x = i * 0.1, l = i % 5 === 0 ? 0.06 : 0.03; m.ln([x, 0, GZ], [x, 0, GZ - l]); }
  /* 地形等高线：随机丘陵叠加成高度场，再用 marching squares 抽出等值线（参考视频里那种层层嵌套的地形线） */
  var rr = mulberry32(5150), H = [];
  for (k = 0; k < 20; k++) H.push([(rr() * 2 - 1) * 2.2, (rr() * 2 - 1) * 1.1, (rr() < 0.3 ? -1 : 1) * (0.35 + rr() * 0.8), 0.22 + rr() * 0.5, 0.16 + rr() * 0.32]);
  var F = function (x, z) {
    var v = 0.12 * Math.sin(x * 1.9 + 0.7) * Math.cos(z * 2.6 - 0.4) + 0.05 * Math.sin(x * 4.3 + z * 3.1), q;
    for (q = 0; q < H.length; q++) { var h = H[q], ex = (x - h[0]) / h[3], ez = (z - h[1]) / h[4]; v += h[2] * Math.exp(-ex * ex - ez * ez); }
    return v;
  };
  var NX = NARROW_G ? 96 : 150, NZ = NARROW_G ? 48 : 76, G = [], sx = 2 * GX / NX, sz = 2 * GZ / NZ, mn = 1e9, mx = -1e9;
  for (j = 0; j <= NZ; j++) for (i = 0; i <= NX; i++) { var v = F(-GX + i * sx, -GZ + j * sz); G.push(v); if (v < mn) mn = v; if (v > mx) mx = v; }
  var LV = NARROW_G ? 14 : 24, W = NX + 1;
  for (k = 1; k < LV; k++) {
    var lv = mn + (mx - mn) * k / LV;
    for (j = 0; j < NZ; j++) for (i = 0; i < NX; i++) {
      var A = G[j * W + i], B = G[j * W + i + 1], C = G[(j + 1) * W + i + 1], D = G[(j + 1) * W + i], x0 = -GX + i * sx, z0 = -GZ + j * sz, P = [];
      if ((A < lv) !== (B < lv)) P.push([x0 + sx * (lv - A) / (B - A), 0, z0]);
      if ((B < lv) !== (C < lv)) P.push([x0 + sx, 0, z0 + sz * (lv - B) / (C - B)]);
      if ((D < lv) !== (C < lv)) P.push([x0 + sx * (lv - D) / (C - D), 0, z0 + sz]);
      if ((A < lv) !== (D < lv)) P.push([x0, 0, z0 + sz * (lv - A) / (D - A)]);
      if (P.length === 2) m.ln(P[0], P[1]);
      else if (P.length === 4) { m.ln(P[0], P[1]); m.ln(P[2], P[3]); }
    }
  }
  var g = compileModel(m, 0.05, 90000);
  var pos = Array.prototype.slice.call(g.pos), meta = Array.prototype.slice.call(g.meta), dn = NARROW_G ? 2600 : 6500;
  for (i = 0; i < dn; i++) { pos.push((rr() * 2 - 1) * (GX - 0.04), 0.002, (rr() * 2 - 1) * (GZ - 0.04)); meta.push(0, 0, rr(), 1); }
  g.dust0 = g.n; g.pos = new Float32Array(pos); g.meta = new Float32Array(meta); g.n = pos.length / 3;
  return g;
}
/* 落点彩色粒子云：8 个槽位，每个槽位一团高斯分布的粒子，位置跟着「织造前沿」走，颜色跟着织机 */
function buildClouds() {
  var rr = mulberry32(6262), n = NARROW_G ? 300 : 900, pos = [], meta = [], s, i;
  for (s = 0; s < 8; s++) for (i = 0; i < n; i++) {
    var u1 = Math.max(rr(), 1e-6), th = rr() * TAU, r = Math.sqrt(-2 * Math.log(u1)) * (i % 4 === 0 ? 0.75 : 0.42);
    pos.push(Math.cos(th) * r * 0.36, Math.pow(rr(), 3) * 0.14, Math.sin(th) * r * 0.22);
    meta.push(s, rr(), rr(), 4);
  }
  return { pos: new Float32Array(pos), meta: new Float32Array(meta), n: pos.length / 3 };
}
var NARROW_G = (host.clientWidth || window.innerWidth) < 760;

/* 实体化：每条折线做成细管（6 边），盒子 / 矩形 / 屋面做成实体面；每个顶点记录「第几织片、织到哪」，
   着色器按进度只显示已经织出来的部分，前沿是熔融发光的那一圈 */
function v3sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function v3len(a) { return Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]); }
function v3n(a) { var l = v3len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
function v3x(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function compileSolid(m, sides, maxSeg) {
  sides = sides || 6; maxSeg = maxSeg || 0.05;
  var P = [], NN = [], A = [], I = [], s, c, i, k, rr = mulberry32(4711);
  function push(p, n, sec, ord, kind) { P.push(p[0], p[1], p[2]); NN.push(n[0], n[1], n[2]); A.push(sec, ord, kind, rr()); return P.length / 3 - 1; }
  for (s = 0; s < m.S.length; s++) {
    var chains = m.S[s], rad = m.R[s] || 0.008, total = 0, ends = [];
    for (c = 0; c < chains.length; c++) { for (i = 1; i < chains[c].length; i++) total += v3len(v3sub(chains[c][i], chains[c][i - 1])); ends.push(total); }
    var acc = 0;
    for (c = 0; c < chains.length; c++) {
      var src = chains[c], pts = [src[0]], cum = [0], l = 0;
      for (i = 1; i < src.length; i++) {
        var a = src[i - 1], b = src[i], L0 = v3len(v3sub(b, a)), n = Math.max(1, Math.ceil(L0 / maxSeg));
        for (k = 1; k <= n; k++) { var t = k / n; pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]); cum.push(l + L0 * t); }
        l += L0;
      }
      var base = P.length / 3, np = pts.length;
      for (i = 0; i < np; i++) {
        var tg = v3n(v3sub(pts[Math.min(np - 1, i + 1)], pts[Math.max(0, i - 1)]));
        var ref = Math.abs(tg[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], u = v3n(v3x(tg, ref)), w = v3x(tg, u);
        var ord = total > 0 ? (acc + cum[i]) / total : 0;
        for (k = 0; k < sides; k++) {
          var an = k / sides * TAU, cs = Math.cos(an), sn = Math.sin(an), nn = [u[0] * cs + w[0] * sn, u[1] * cs + w[1] * sn, u[2] * cs + w[2] * sn];
          push([pts[i][0] + nn[0] * rad, pts[i][1] + nn[1] * rad, pts[i][2] + nn[2] * rad], nn, s, ord, 0);
        }
      }
      for (i = 0; i < np - 1; i++) for (k = 0; k < sides; k++) { var k2 = (k + 1) % sides, v0 = base + i * sides + k, v1 = base + i * sides + k2; I.push(v0, v1, v1 + sides, v0, v1 + sides, v0 + sides); }
      acc += l;
    }
    m.F[s].forEach(function (f) {
      var ord = total > 0 ? (f.after > 0 ? ends[f.after - 1] : 0) / total : 0, p = f.p;
      var nf = v3n(v3x(v3sub(p[1], p[0]), v3sub(p[2], p[0]))), b0 = P.length / 3;
      p.forEach(function (q) { push(q, nf, s, ord, 1); });
      for (var j = 1; j < p.length - 1; j++) I.push(b0, b0 + j, b0 + j + 1);
    });
    m.T[s].forEach(function (st) {
      var ord = total > 0 ? (st.after > 0 ? ends[st.after - 1] : 0) / total : 0, A1 = st.a, B1 = st.b;
      for (var j = 0; j < A1.length - 1; j++) {
        var nq = v3n(v3x(v3sub(A1[j + 1], A1[j]), v3sub(B1[j], A1[j]))), b1 = P.length / 3;
        push(A1[j], nq, s, ord, 1); push(A1[j + 1], nq, s, ord, 1); push(B1[j + 1], nq, s, ord, 1); push(B1[j], nq, s, ord, 1);
        I.push(b1, b1 + 1, b1 + 2, b1, b1 + 2, b1 + 3);
      }
    });
  }
  var nv = P.length / 3;
  return { pos: new Float32Array(P), nrm: new Float32Array(NN), att: new Float32Array(A), idx: nv > 65535 ? new Uint32Array(I) : new Uint16Array(I), big: nv > 65535, n: nv, ni: I.length };
}
/* 织造台：一块有厚度的深色石板（顶面有细格纹） */
function buildSlab() {
  var GX = 2.44, GZ = 1.28, H = 0.14, P = [], NN = [], A = [], I = [];
  var c = [[-GX, -H, -GZ], [GX, -H, -GZ], [GX, -H, GZ], [-GX, -H, GZ], [-GX, 0, -GZ], [GX, 0, -GZ], [GX, 0, GZ], [-GX, 0, GZ]];
  [[[4, 5, 6, 7], [0, 1, 0]], [[0, 1, 2, 3], [0, -1, 0]], [[3, 2, 6, 7], [0, 0, 1]], [[1, 0, 4, 5], [0, 0, -1]], [[2, 1, 5, 6], [1, 0, 0]], [[0, 3, 7, 4], [-1, 0, 0]]].forEach(function (f) {
    var b = P.length / 3;
    f[0].forEach(function (q) { P.push(c[q][0], c[q][1], c[q][2]); NN.push(f[1][0], f[1][1], f[1][2]); A.push(0, 0, 2, 0); });
    I.push(b, b + 1, b + 2, b, b + 2, b + 3);
  });
  return { pos: new Float32Array(P), nrm: new Float32Array(NN), att: new Float32Array(A), idx: new Uint16Array(I), n: P.length / 3, ni: I.length };
}

/* =====================================================================
   4. DOM 引用与构建
   ===================================================================== */
function $(id) { return SR.getElementById(id); }
var glc = $("gl"), fxc = $("fx"), board = $("board"), fitIn = $("fitIn"), nr = $("nr"), mid = $("mid");
var swBox = $("sws"), loomBox = $("loom"), secsBox = $("secs"), slabBox = $("slabs"), dlBox = $("dl"), logBox = $("log"), codeBox = $("code");
var stepEls = [].slice.call(SR.querySelectorAll("#steps li"));
function pad(n, w) { n = String(n); while (n.length < w) n = "0" + n; return n; }
function fmt(n) { return Math.round(n).toLocaleString("en-US"); }
function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]; }); }
function hms(d) { d = d || new Date(); return pad(d.getHours(), 2) + ":" + pad(d.getMinutes(), 2) + ":" + pad(d.getSeconds(), 2); }
function mmss(s) { s = Math.max(0, Math.round(s)); return pad(Math.floor(s / 60), 2) + ":" + pad(s % 60, 2); }
function hexA(h, a) { var n = parseInt(h.slice(1), 16); return "rgba(" + (n >> 16 & 255) + "," + (n >> 8 & 255) + "," + (n & 255) + "," + a + ")"; }
function tint(h, k) { var n = parseInt(h.slice(1), 16), r = n >> 16 & 255, g = n >> 8 & 255, b = n & 255; return [Math.round(r + (255 - r) * k), Math.round(g + (255 - g) * k), Math.round(b + (255 - b) * k)]; }
function rgbA(c, a) { return "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + a + ")"; }
function hex3(h) { var n = parseInt(h.slice(1), 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; }

/* 机组阵列（左栏） */
var SW = [];
AGENTS.forEach(function (a, i) {
  var d = document.createElement("div");
  d.className = "sw"; d.style.setProperty("--c", a.c);
  d.innerHTML = '<div class="sw-h"><span class="sid">U' + pad(i + 1, 2) + '</span><span class="nm">' + a.id.toUpperCase() + '</span><span class="role">' + a.role + '</span></div>' +
    '<div class="sw-t">待命</div>' +
    '<div class="sw-r"><span class="sw-tag">待命</span><div class="sw-m"><span class="bar"><i></i></span><span class="v">0.0</span></div><div class="sw-g">' + new Array(25).join("<i></i>") + '</div></div>';
  swBox.appendChild(d);
  SW.push({ el: d, t: d.querySelector(".sw-t"), tag: d.querySelector(".sw-tag"), bar: d.querySelector(".sw-m .bar i"), v: d.querySelector(".sw-m .v"), hist: d.querySelectorAll(".sw-g i"),
    hv: [], rate: 0.6 + Math.random(), cls: "", txt: "", tagTxt: "", lastBeat: a.beat[0] });
});

/* 数据替换后同步左栏机组标签（阵列 DOM 只在 mount 时建一次） */
function refreshAgentLabels() {
  AGENTS.forEach(function (a, i) {
    var s = SW[i];
    if (!s) return;
    var nm = s.el.querySelector(".nm"), role = s.el.querySelector(".role");
    if (nm) nm.textContent = a.id.toUpperCase();
    if (role) role.textContent = a.role;
  });
}

/* 织机旁的标签（中栏两侧各 4 个） */
var SPF = [[0.17, 336], [0.26, 290], [0.35, 352], [0.44, 304], [0.56, 304], [0.65, 352], [0.74, 290], [0.83, 336]];
var SLOTY = [244, 300, 356, 412];
var SLAB = [];
(function () {
  var left = [0, 1, 2, 3].sort(function (a, b) { return SPF[a][1] - SPF[b][1]; });
  var right = [4, 5, 6, 7].sort(function (a, b) { return SPF[a][1] - SPF[b][1]; });
  function mk(i, side, slot) {
    var a = AGENTS[i], d = document.createElement("div");
    d.className = "slab " + side; d.style.setProperty("--c", a.c); d.style.top = SLOTY[slot] + "px";
    d.innerHTML = '<div class="h"><b>U' + pad(i + 1, 2) + '</b><span>' + a.id.toUpperCase() + '</span></div><div class="t">待命</div><div class="k">0.0 m/s</div>';
    slabBox.appendChild(d);
    SLAB[i] = { el: d, t: d.querySelector(".t"), k: d.querySelector(".k"), side: side, cls: "", txt: "" };
  }
  left.forEach(function (i, s) { mk(i, "l", s); });
  right.forEach(function (i, s) { mk(i, "r", s); });
})();

/* 织机卡（中栏）与织片清单（右栏），每个项目重建 */
var cardEls = [], secEls = [];
function buildJobDom() {
  var j = job();
  loomBox.innerHTML = ""; secsBox.innerHTML = ""; cardEls = []; secEls = [];
  loomBox.style.gridTemplateColumns = "repeat(" + j.secs.length + ",minmax(0,1fr))";
  j.secs.forEach(function (s, i) {
    var a = AGENTS[AGI[s.ag]];
    var b = document.createElement("button");
    b.type = "button"; b.className = "lc idle"; b.setAttribute("data-s", i); b.style.setProperty("--c", a.c);
    b.innerHTML = '<div class="lc-h"><b>U' + pad(AGI[s.ag] + 1, 2) + '</b><span>' + pad(i + 1, 2) + " · " + s.en + '</span></div><div class="lc-t">' + esc(s.task) + '</div><div class="lc-b"><span class="bar"><i></i></span><span class="p">0%</span></div>';
    loomBox.appendChild(b);
    cardEls.push({ el: b, bar: b.querySelector(".bar i"), p: b.querySelector(".p"), cls: "" });
    var r = document.createElement("button");
    r.type = "button"; r.className = "sr"; r.setAttribute("data-s", i); r.style.setProperty("--c", a.c);
    r.innerHTML = '<span class="i">' + pad(i + 1, 2) + '</span><span class="n"><b>' + esc(s.n + " · " + s.task) + '</b><span><em>U' + pad(AGI[s.ag] + 1, 2) + " " + a.id + '</em> · ' + s.en + '</span></span><span class="bar"><i></i></span><span class="p">0%</span>';
    secsBox.appendChild(r);
    secEls.push({ el: r, bar: r.querySelector(".bar i"), p: r.querySelector(".p"), cls: "" });
  });
  $("pjId").textContent = j.id + " · " + j.kindName;
  $("pjT").textContent = j.title;
  $("pjMeta").textContent = pad(j.secs.length, 2) + " SECTIONS";
  $("sbJob").textContent = j.id;
  if (L.w > 1) layout();
}

/* 事件流 */
var LOG = [];
function log(agentIdx, verb, text) {
  LOG.unshift({ t: hms(), a: agentIdx, v: verb, x: text, fresh: true });
  if (LOG.length > 14) LOG.length = 14;
  if (!logBox) return;
  logBox.innerHTML = LOG.map(function (r) {
    var who = r.a == null ? '<span class="a" style="--c:#9cd0ff">CHIEF</span>' : '<span class="a" style="--c:' + AGENTS[r.a].c + '">U' + pad(r.a + 1, 2) + " " + AGENTS[r.a].id.slice(0, 4).toUpperCase() + "</span>";
    return '<div class="lr' + (r.fresh ? " fresh" : "") + '"><span>' + r.t + "</span>" + who + '<span class="x">' + esc(r.v + " · " + r.x) + "</span></div>";
  }).join("");
  LOG.forEach(function (r) { r.fresh = false; });
}

/* 交付记录 */
var DELIV = [];
if (opts && opts.delivery && opts.delivery.list) {
  DELIV = opts.delivery.list.slice(0, 4).map(function (r, i) { return { t: r.t || hms().slice(0, 5), id: r.id || "FLOW-" + (i + 1), title: r.title || r.task || "实时请求", d: r.d || "—", fresh: false }; });
}
var TEL = { deliv: 0, silk: 0, knots: 0 };
function gwApplyTelemetry() { if (!opts || !opts.telemetry) return; TEL.deliv = opts.telemetry.deliv || 0; TEL.silk = opts.telemetry.silk || 0; TEL.knots = opts.telemetry.knots || 0; }
gwApplyTelemetry();
function renderDeliv() {
  dlBox.innerHTML = DELIV.map(function (r) {
    return '<div class="dr' + (r.fresh ? " new" : "") + '"><span>' + r.t + "</span><span>" + r.id + '</span><span class="t">' + esc(r.title) + '</span><span class="d">' + r.d + "</span></div>";
  }).join("");
  DELIV.forEach(function (r) { r.fresh = false; });
  $("delivMeta").textContent = TEL.deliv + " 笔成功";
}

/* =====================================================================
   5. 05 执行代码：织网脚本按阶段一直往下写（逐字敲出，当前行高亮，织网阶段换成丝光橙）
   ===================================================================== */
var KW_RE = /^(for|in|with|as|if|else|elif|assert|return|def|not|and|or|await|async|yield|True|False|None|while|try|except|lambda|import|from)$/;
function tokenize(src) {
  var out = [], m, re = /("[^"]*"?)|(#.*$)|([A-Za-z_][A-Za-z0-9_]*)|(\d+(?:\.\d+)?)|([^"#A-Za-z_\d]+)/g;
  while ((m = re.exec(src))) {
    if (m[1]) { var inner = m[1].replace(/"/g, ""); out.push([AGI.hasOwnProperty(inner) ? AGENTS[AGI[inner]].c : "xs", m[1]]); }
    else if (m[2]) out.push(["xc", m[2]]);
    else if (m[3]) out.push([KW_RE.test(m[3]) ? "xk" : src.charAt(re.lastIndex) === "(" ? "xf" : "", m[3]]);
    else if (m[4]) out.push(["xn", m[4]]);
    else out.push(["", m[5]]);
  }
  return out;
}
function lineHTML(Ln, upto) {
  var h = "", left = upto, i, tk, take, s;
  for (i = 0; i < Ln.t.length && left > 0; i++) {
    tk = Ln.t[i]; take = Math.min(tk[1].length, left); left -= take; s = esc(tk[1].slice(0, take));
    if (!tk[0]) h += s;
    else if (tk[0].charAt(0) === "#") h += '<span style="color:' + tk[0] + '">' + s + "</span>";
    else h += '<span class="' + tk[0] + '">' + s + "</span>";
  }
  return h || " ";
}
var CODE = { q: [], lines: [], n: 0, cur: null, chars: 0, pause: 0, idle: 0.3, hot: false, hlEl: null, si: 0, MAX: 40 };
function cPush(src) { CODE.q.push(src); }
function cNewLine(src) {
  var C = CODE, t = tokenize(src), len = 0;
  t.forEach(function (x) { len += x[1].length; });
  C.n = C.n >= 9999 ? 1 : C.n + 1;
  var li = document.createElement("li");
  li.setAttribute("data-n", C.n); li.innerHTML = " ";
  var Ln = { t: t, len: len, el: li, typed: 0 };
  C.lines.push(Ln); codeBox.appendChild(li);
  if (C.lines.length > C.MAX) { var o = C.lines.shift(); if (o.el.parentNode) o.el.parentNode.removeChild(o.el); }
  codeBox.scrollTop = codeBox.scrollHeight;
  var sc = codeBox.scrollTop > 0;
  if (codeBox.classList.contains("sc") !== sc) codeBox.classList.toggle("sc", sc);
  return Ln;
}
function cFinish(Ln) { if (Ln && Ln.typed < Ln.len) { Ln.typed = Ln.len; Ln.el.innerHTML = lineHTML(Ln, Ln.len); } }
function setCur(tp) {
  var C = CODE, Ln = C.lines[C.lines.length - 1]; if (!Ln) return;
  var cls = "hl cur" + (tp ? " tp" : "") + (C.hot ? " hot" : "");
  if (C.hlEl !== Ln.el) { if (C.hlEl) C.hlEl.className = ""; C.hlEl = Ln.el; }
  if (Ln.el.className !== cls) Ln.el.className = cls;
}
function rpick(a) { return a[Math.floor(Math.random() * a.length)]; }
function rint(a, b) { return a + Math.floor(Math.random() * (b - a + 1)); }
function codePhase(k) {
  var j = job(), n = j.secs.length;
  if (k === "dispatch") {
    if (CODE.n === 0) { cPush("from heavenworks import core, sat, loom, stage"); cPush(""); } else cPush("");
    cPush("# ── " + j.id + " · " + j.title + " ──");
    cPush('job = core.load("' + j.id + '", kind="' + j.kind + '")');
    cPush("units = sat.link(" + AGENTS.length + ")");
    cPush("for sec in job.sections:   # " + n + " 个织片");
    CODE.si = 0;
  } else if (k === "spin") {
    cPush("silk = units.spin(rate=" + (3.6 + Math.random() * 1.4).toFixed(1) + ")   # 吐丝");
    cPush("loom.attach(silk, heddles=" + n + ")");
  } else if (k === "weave") {
    cPush("with loom.weave(job, parallel=3) as w:");
  } else if (k === "verify") {
    cPush("report = stage.verify(tol=0.002)   # 全网校验");
    cPush('assert report.broken == 0, "断丝"');
  } else if (k === "deliver") {
    cPush('core.deliver(job, to="CHIEF")');
    cPush('archive("' + j.id + '")   # 交付 ✓');
  } else if (k === "unravel") {
    cPush("loom.release()   # 收网");
  }
}
function codeSecStart(i) { var s = job().secs[i]; cPush('    w.start("' + s.en + '", by="' + s.ag + '")   # ' + s.task); }
function codeSecDone(i) { var s = job().secs[i]; cPush("    w.commit(" + i + ")   # ✓ " + s.n + " " + fmt(curModel().secCount[i]) + " 结点"); }
function codeFill() {
  var k = PHASES[ST.ph], j = job(), a = AGENTS[rint(0, AGENTS.length - 1)], s;
  if (k === "dispatch") {
    if (CODE.si < j.secs.length) { s = j.secs[CODE.si]; cPush('    core.dispatch("' + s.en + '", to="' + s.ag + '")'); CODE.si++; }
    else cPush("core.heartbeat()   # " + (0.8 + Math.random() * 0.1).toFixed(2) + " Hz");
  }
  else if (k === "spin") cPush(rpick([
    'silk.tension("' + a.id + '", ' + (0.7 + Math.random() * 0.25).toFixed(2) + ")",
    "silk.anchor(heddle=" + rint(0, j.secs.length - 1) + ")"
  ]));
  else if (k === "weave") {
    var act = []; for (var q = 0; q < j.secs.length; q++) if (ST.prog[q] > 0 && ST.prog[q] < 1) act.push(q);
    s = act.length ? j.secs[rpick(act)] : j.secs[0];
    cPush(rpick([
      '    w.knot("' + s.en + '", n=' + rint(48, 320) + ")",
      '    w.pass("' + s.en + '", layer=' + rint(2, 18) + ")",
      '    w.tension("' + s.ag + '", ' + (0.72 + Math.random() * 0.24).toFixed(2) + ")",
      '    w.check("' + s.en + '", gap=0.00' + rint(1, 4) + ")   # ok"
    ]));
  }
  else if (k === "verify") cPush("stage.scan(y=" + (Math.max(0, ST.verY)).toFixed(2) + ")   # " + rint(0, 2) + " 处微调");
  else if (k === "deliver") cPush(rpick(['core.ack("' + a.id + '")', "core.notify(channels=" + rint(2, 5) + ")"]));
  else cPush(rpick(["sat.idle()", "loom.clear(knots=" + rint(800, 4000) + ")"]));
}
function codeStep(dt) {
  var C = CODE, Ln = C.cur;
  C.hot = PHASES[ST.ph] === "weave";
  if (C.q.length > 8) { cFinish(Ln); while (C.q.length > 3) cFinish(cNewLine(C.q.shift())); Ln = C.cur = null; }
  if (Ln && Ln.typed < Ln.len) {
    var backlog = Ln.len - Ln.typed, i;
    for (i = 0; i < C.q.length; i++) backlog += C.q[i].length;
    C.chars += dt * Math.min(280, 58 + backlog * 0.9);
    var nt = Math.min(Ln.len, Math.floor(C.chars));
    if (nt !== Ln.typed) { Ln.typed = nt; Ln.el.innerHTML = lineHTML(Ln, nt); }
    if (Ln.typed >= Ln.len) C.pause = C.q.length ? 0.04 + Math.random() * 0.08 : 0.1 + Math.random() * 0.2;
    setCur(true);
    return;
  }
  if (C.pause > 0) { C.pause -= dt; setCur(false); return; }
  if (!C.q.length) {
    C.idle -= dt;
    if (C.idle > 0) { setCur(false); return; }
    C.idle = 0.2 + Math.random() * 0.55;
    codeFill();
  }
  C.cur = cNewLine(C.q.shift()); C.chars = 0;
  setCur(true);
}

/* =====================================================================
   6. 机械：顶部总控机械 + 8 台织机（写实工业风：喷涂灰、铝件、橡胶、工业橙、金箔；WebGL 打光，部件可联动）
   ===================================================================== */
var NARROW = (host.clientWidth || window.innerWidth) < 760;
var MO = [], curObj = null, curPart = null;
var I3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
var M_DARK = 0, M_PAINT = 1, M_LED = 2, M_GLASS = 3, M_PANEL = 4, M_RUBBER = 5, M_GOLD = 6, M_ORANGE = 7, M_ALU = 8, M_BRASS = 9;
function nrm(v) { var l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
function rotAxis(ax, a) {
  var x = ax[0], y = ax[1], z = ax[2], c = Math.cos(a), s = Math.sin(a), t = 1 - c;
  return [t * x * x + c, t * x * y + s * z, t * x * z - s * y, t * x * y - s * z, t * y * y + c, t * y * z + s * x, t * x * z + s * y, t * y * z - s * x, t * z * z + c];
}
function alignY(d) { d = nrm(d); var ref = Math.abs(d[1]) < 0.95 ? [0, 1, 0] : [1, 0, 0]; var u = nrm(v3x(ref, d)), w = v3x(u, d); return [u[0], u[1], u[2], d[0], d[1], d[2], w[0], w[1], w[2]]; }
var AXX = rotAxis([0, 0, 1], -Math.PI / 2), AXZ = rotAxis([1, 0, 0], Math.PI / 2);
function TT(m, t) { return { m: m || I3, t: t || [0, 0, 0] }; }
function tf(T, p) { if (!T) return p; var m = T.m; return [m[0] * p[0] + m[3] * p[1] + m[6] * p[2] + T.t[0], m[1] * p[0] + m[4] * p[1] + m[7] * p[2] + T.t[1], m[2] * p[0] + m[5] * p[1] + m[8] * p[2] + T.t[2]]; }
function tn(T, n) { return T ? nrm(mApply(T.m, n)) : nrm(n); }
function obj(o) {
  curObj = { parts: [], V: [], N: [], M: [], I: [], emit: o.emit, ep: o.ep || 0, top: o.top, spin: o.spin || 0, yaw: o.yaw || 0, pitch: o.pitch || 0.3, s: o.s || 1, t: 0 };
  MO.push(curObj); return curObj;
}
function part(a) {
  a = a || {};
  curPart = { i0: curObj.I.length, n: 0, ax: a.ax || null, pv: a.pv || [0, 0, 0], sp: a.sp || 0, osc: a.osc || 0, of: a.of || 0.9, ph: a.ph || 0, ao: a.ao || 0, pa: a.pa === undefined ? -1 : a.pa, R: I3, T: [0, 0, 0] };
  curObj.parts.push(curPart); return curObj.parts.length - 1;
}
function V(p, n, m) { var o = curObj; o.V.push(p[0], p[1], p[2]); o.N.push(n[0], n[1], n[2]); o.M.push(m); return o.V.length / 3 - 1; }
function quad(a, b, c, d) { curObj.I.push(a, b, c, a, c, d); curPart.n = curObj.I.length - curPart.i0; }
function rpt(r, y, t) { return [r * Math.cos(t), y, r * Math.sin(t)]; }
/* 车削体：profile 从上往下、从轴往外排 [[半径, 高度], ...]；smooth=true 时法线平滑 */
function lathe(prof, seg, mat, T, smooth) {
  var i, j, np = prof.length;
  if (smooth) {
    var vn = [], base = curObj.V.length / 3;
    for (i = 0; i < np; i++) { var a = prof[Math.max(0, i - 1)], b = prof[Math.min(np - 1, i + 1)], l = Math.sqrt((b[0] - a[0]) * (b[0] - a[0]) + (b[1] - a[1]) * (b[1] - a[1])) || 1; vn.push([-(b[1] - a[1]) / l, (b[0] - a[0]) / l]); }
    for (i = 0; i < np; i++) for (j = 0; j <= seg; j++) { var th = j / seg * TAU, c = Math.cos(th), s = Math.sin(th); V(tf(T, [prof[i][0] * c, prof[i][1], prof[i][0] * s]), tn(T, [vn[i][0] * c, vn[i][1], vn[i][0] * s]), mat); }
    for (i = 0; i < np - 1; i++) for (j = 0; j < seg; j++) { var k0 = base + i * (seg + 1) + j, k1 = k0 + seg + 1; quad(k0, k0 + 1, k1 + 1, k1); }
    return;
  }
  var flat = seg <= 8;
  for (i = 0; i < np - 1; i++) {
    var p0 = prof[i], p1 = prof[i + 1], ll = Math.sqrt((p1[0] - p0[0]) * (p1[0] - p0[0]) + (p1[1] - p0[1]) * (p1[1] - p0[1])) || 1, nr = -(p1[1] - p0[1]) / ll, ny = (p1[0] - p0[0]) / ll;
    for (j = 0; j < seg; j++) {
      var t0 = j / seg * TAU, t1 = (j + 1) / seg * TAU, tm = (t0 + t1) / 2;
      var n0 = flat ? [nr * Math.cos(tm), ny, nr * Math.sin(tm)] : [nr * Math.cos(t0), ny, nr * Math.sin(t0)], n1 = flat ? n0 : [nr * Math.cos(t1), ny, nr * Math.sin(t1)];
      quad(V(tf(T, rpt(p0[0], p0[1], t0)), tn(T, n0), mat), V(tf(T, rpt(p0[0], p0[1], t1)), tn(T, n1), mat), V(tf(T, rpt(p1[0], p1[1], t1)), tn(T, n1), mat), V(tf(T, rpt(p1[0], p1[1], t0)), tn(T, n0), mat));
    }
  }
}
function torus(R, r, mat, T, su, sv) {
  su = su || 40; sv = sv || 8;
  var base = curObj.V.length / 3, i, j;
  for (i = 0; i <= su; i++) { var u = i / su * TAU, cu = Math.cos(u), snu = Math.sin(u);
    for (j = 0; j <= sv; j++) { var v = j / sv * TAU, cv = Math.cos(v), snv = Math.sin(v); V(tf(T, [(R + r * cv) * cu, r * snv, (R + r * cv) * snu]), tn(T, [cv * cu, snv, cv * snu]), mat); } }
  for (i = 0; i < su; i++) for (j = 0; j < sv; j++) { var a = base + i * (sv + 1) + j, b = a + sv + 1; quad(a, b, b + 1, a + 1); }
}
function box(c, s, mat, T) {
  var hx = s[0] / 2, hy = s[1] / 2, hz = s[2] / 2;
  var F = [[[1, 0, 0], [[hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz], [hx, -hy, hz]]], [[-1, 0, 0], [[-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz], [-hx, -hy, -hz]]],
    [[0, 1, 0], [[-hx, hy, -hz], [-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz]]], [[0, -1, 0], [[-hx, -hy, hz], [-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz]]],
    [[0, 0, 1], [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]], [[0, 0, -1], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]]];
  F.forEach(function (f) { var id = f[1].map(function (p) { return V(tf(T, [p[0] + c[0], p[1] + c[1], p[2] + c[2]]), tn(T, f[0]), mat); }); quad(id[0], id[1], id[2], id[3]); });
}
function sph(c, r, mat, seg) { var pr = [], k; for (k = 0; k <= 12; k++) { var a = k / 12 * Math.PI; pr.push([Math.max(0.0001, r * Math.sin(a)), r * Math.cos(a)]); } lathe(pr, seg || 24, mat, TT(I3, c), true); }
function cyl(c, r, h, mat, m, seg) { lathe([[0.0001, h / 2], [r, h / 2], [r, -h / 2], [0.0001, -h / 2]], seg || 22, mat, TT(m, c)); }
function tube(a, b, r, mat, seg) { var d = v3sub(b, a), L0 = v3len(d); lathe([[r, L0 / 2], [r, -L0 / 2]], seg || 12, mat, TT(alignY(d), [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2])); }
function pipe(pts, r, mat) { for (var i = 1; i < pts.length; i++) { tube(pts[i - 1], pts[i], r, mat); if (i < pts.length - 1) sph(pts[i], r, mat, 10); } }
function nozzle(y, r, mat) { lathe([[0.0001, y], [r, y], [r, y - 0.03], [r * 0.7, y - 0.08], [r * 0.32, y - 0.12], [0.0001, y - 0.12]], 18, mat || M_BRASS); }
function boltRing(y, R, n, r, mat) { for (var k = 0; k < n; k++) { var a = k / n * TAU; cyl([Math.cos(a) * R, y, Math.sin(a) * R], r, r * 1.2, mat || M_ALU, null, 8); } }

/* ---- 8 台织机：每个 Agent 一台真实造型的工业设备 ---- */
(function buildUnits() {
  var k, a, p1, p2, e;
  /* U01 code_smith · 挤出喷头：滑轨小车 + 散热片 + 风扇 + 黄铜喷嘴 */
  obj({ emit: [0, -0.31, 0], top: [0, 0.6, 0], yaw: -0.55, pitch: 0.3, s: 1.12 });
  part();
  box([0, 0.55, 0], [0.92, 0.07, 0.12], M_ALU); box([0, 0.55, 0.062], [0.92, 0.022, 0.006], M_DARK);
  box([0, 0.47, 0], [0.32, 0.08, 0.2], M_DARK);
  [-0.12, 0.12].forEach(function (x) { cyl([x, 0.47, 0.104], 0.012, 0.01, M_ALU, AXZ, 8); });
  box([0, 0.2, 0], [0.42, 0.42, 0.34], M_PAINT);
  box([0, 0.2, 0.171], [0.36, 0.36, 0.004], M_DARK);
  cyl([0, 0.22, 0.18], 0.15, 0.02, M_DARK, AXZ, 28); torus(0.138, 0.01, M_DARK, TT(AXZ, [0, 0.22, 0.196]), 32, 6);
  box([0, 0.22, 0.2], [0.27, 0.008, 0.006], M_DARK); box([0, 0.22, 0.2], [0.008, 0.27, 0.006], M_DARK);
  for (k = 0; k < 9; k++) box([0.25, 0.2, -0.14 + k * 0.035], [0.08, 0.36, 0.012], M_ALU);
  box([-0.11, 0.39, 0.174], [0.13, 0.025, 0.006], M_ORANGE);
  box([0.13, 0.39, 0.174], [0.03, 0.014, 0.006], M_LED);
  box([0, -0.05, 0], [0.2, 0.08, 0.2], M_ALU);
  box([0, -0.13, 0], [0.13, 0.08, 0.13], M_BRASS);
  nozzle(-0.17, 0.045, M_BRASS);
  pipe([[-0.15, 0.42, -0.12], [-0.25, 0.5, -0.14], [-0.38, 0.53, -0.1]], 0.018, M_RUBBER);
  part({ ax: [0, 0, 1], pv: [0, 0.22, 0.19], sp: 12 });
  for (k = 0; k < 5; k++) { a = k / 5 * TAU; box([0, 0, 0], [0.1, 0.035, 0.005], M_DARK, TT(rotAxis([0, 0, 1], a + 0.4), [Math.cos(a) * 0.07, 0.22 + Math.sin(a) * 0.07, 0.192])); }
  cyl([0, 0.22, 0.195], 0.035, 0.02, M_RUBBER, AXZ, 16);

  /* U02 research · 激光雷达：吊装支架 + 旋转扫描头 + 底部透镜 */
  obj({ emit: [0, -0.25, 0], top: [0, 0.6, 0], yaw: 0.3, s: 1.12 });
  part();
  cyl([0, 0.585, 0], 0.12, 0.03, M_DARK, null, 24); tube([0, 0.57, 0], [0, 0.4, 0], 0.03, M_ALU); box([0, 0.39, 0], [0.26, 0.025, 0.26], M_DARK);
  lathe([[0.0001, 0.0], [0.22, 0.0], [0.25, -0.03], [0.25, -0.12], [0.21, -0.16], [0.0001, -0.16]], 36, M_DARK);
  lathe([[0.252, -0.05], [0.252, -0.07]], 36, M_ALU);
  lathe([[0.0001, -0.16], [0.1, -0.16], [0.09, -0.2], [0.05, -0.225], [0.0001, -0.235]], 24, M_GLASS, null, true);
  box([0.255, -0.08, 0], [0.05, 0.05, 0.08], M_RUBBER); pipe([[0.28, -0.08, 0], [0.33, -0.02, 0.02], [0.32, 0.2, 0.05], [0.12, 0.38, 0.05]], 0.012, M_RUBBER);
  part({ ax: [0, 1, 0], sp: 3.2 });
  lathe([[0.0001, 0.36], [0.2, 0.36], [0.24, 0.34], [0.25, 0.3], [0.25, 0.05], [0.22, 0.02], [0.0001, 0.02]], 40, M_PAINT);
  torus(0.25, 0.008, M_DARK, TT(I3, [0, 0.3, 0]), 40, 5);
  box([0, 0.18, 0.235], [0.22, 0.17, 0.04], M_GLASS); box([0, 0.18, -0.235], [0.16, 0.12, 0.04], M_GLASS);
  box([0.09, 0.28, 0.25], [0.025, 0.012, 0.006], M_LED);

  /* U03 builder · 四旋翼无人机：碳纤机臂 + 电机 + 桨叶 + 云台相机 */
  obj({ emit: [0, -0.2, 0.06], top: [0, 0.14, 0], spin: 0.18, yaw: 0.3, pitch: 0.44, s: 1.28 });
  part();
  box([0, 0, 0], [0.3, 0.07, 0.22], M_DARK); box([0, 0.055, 0], [0.26, 0.05, 0.18], M_PAINT);
  box([0, 0.1, -0.02], [0.16, 0.04, 0.12], M_RUBBER); box([0, 0.1, 0.042], [0.163, 0.04, 0.008], M_ORANGE);
  box([0.1, 0.082, 0.09], [0.03, 0.01, 0.006], M_LED);
  var hubs = [];
  for (k = 0; k < 4; k++) {
    a = (k + 0.5) / 4 * TAU; e = [Math.cos(a) * 0.47, 0.02, Math.sin(a) * 0.47]; hubs.push(e);
    tube([Math.cos(a) * 0.12, 0, Math.sin(a) * 0.09], e, 0.02, M_DARK, 8);
    cyl(e, 0.045, 0.07, M_ALU, null, 18); cyl([e[0], 0.068, e[2]], 0.04, 0.025, M_DARK, null, 18);
    box([e[0], 0.02, e[2] + (e[2] > 0 ? 0.045 : -0.045)], [0.02, 0.012, 0.006], k < 2 ? M_LED : M_ORANGE);
  }
  [-1, 1].forEach(function (sd) {
    tube([sd * 0.08, -0.03, -0.06], [sd * 0.12, -0.15, -0.09], 0.009, M_DARK, 8); tube([sd * 0.08, -0.03, 0.06], [sd * 0.12, -0.15, 0.09], 0.009, M_DARK, 8);
    tube([sd * 0.12, -0.155, -0.15], [sd * 0.12, -0.155, 0.15], 0.011, M_DARK, 8);
  });
  box([0, -0.06, 0.06], [0.06, 0.04, 0.06], M_DARK); sph([0, -0.11, 0.07], 0.05, M_DARK, 18); cyl([0, -0.11, 0.115], 0.026, 0.02, M_GLASS, AXZ, 16);
  for (k = 0; k < 4; k++) {
    part({ ax: [0, 1, 0], pv: hubs[k], sp: 16 + k * 1.3 });
    box([0, 0, 0], [0.36, 0.006, 0.03], M_RUBBER, TT(rotAxis([0, 1, 0], k * 0.7), [hubs[k][0], 0.088, hubs[k][2]]));
  }

  /* U04 review · 通信卫星：金箔六棱舱 + 高增益天线 + 太阳翼 */
  obj({ emit: [0, -0.36, 0], top: [0, 0.52, 0], spin: 0.12, yaw: 0.6, s: 1.08 });
  part();
  lathe([[0.0001, 0.24], [0.22, 0.24], [0.22, -0.2], [0.0001, -0.2]], 6, M_GOLD);
  lathe([[0.0001, 0.262], [0.235, 0.262], [0.235, 0.24], [0.0001, 0.24]], 6, M_PAINT);
  lathe([[0.0001, -0.2], [0.235, -0.2], [0.235, -0.222], [0.0001, -0.222]], 6, M_PAINT);
  tube([0, 0.262, 0], [0.05, 0.38, 0.05], 0.014, M_ALU, 8);
  lathe([[0.0001, 0.0], [0.06, 0.005], [0.12, 0.02], [0.17, 0.046]], 32, M_PAINT, TT(rotAxis([1, 0, 0], -0.55), [0.05, 0.39, 0.05]), true);
  tube([0.05, 0.39, 0.05], [0.05, 0.47, 0.1], 0.006, M_DARK, 6);
  box([-0.17, 0.12, 0.12], [0.07, 0.07, 0.07], M_DARK); cyl([-0.17, 0.12, 0.16], 0.025, 0.02, M_GLASS, AXZ, 12);
  for (k = 0; k < 4; k++) { a = (k + 0.5) / 4 * TAU; lathe([[0.0001, -0.222], [0.025, -0.222], [0.035, -0.27], [0.0001, -0.27]], 10, M_DARK, TT(I3, [Math.cos(a) * 0.15, 0, Math.sin(a) * 0.15])); }
  nozzle(-0.222, 0.05, M_ALU);
  part({ ax: [1, 0, 0], ao: 1.05, osc: 0.25, of: 0.35 });
  [-1, 1].forEach(function (sd) {
    tube([sd * 0.22, 0.02, 0], [sd * 0.34, 0.02, 0], 0.012, M_ALU, 8); box([sd * 0.35, 0.02, 0], [0.03, 0.04, 0.04], M_DARK);
    box([sd * 0.62, 0.02, 0], [0.5, 0.012, 0.3], M_PANEL); box([sd * 0.62, 0.02, 0], [0.52, 0.007, 0.32], M_ALU);
  });

  /* U05 data_ops · 倒装工业机械臂：吊装底座 + 回转 + 大臂 + 小臂 + 喷枪 */
  obj({ emit: [0, -0.53, 0], ep: 3, top: [0, 0.6, 0], yaw: 0.75, s: 1.12 });
  part();
  box([0, 0.585, 0], [0.4, 0.035, 0.4], M_DARK);
  [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (q) { cyl([q[0] * 0.16, 0.61, q[1] * 0.16], 0.016, 0.02, M_ALU, null, 8); });
  cyl([0, 0.53, 0], 0.14, 0.08, M_DARK, null, 28);
  p1 = part({ ax: [0, 1, 0], osc: 0.7, of: 0.45 });
  cyl([0, 0.44, 0], 0.13, 0.1, M_ORANGE, null, 28);
  box([0, 0.33, 0], [0.16, 0.14, 0.18], M_ORANGE);
  cyl([0, 0.31, 0], 0.085, 0.25, M_DARK, AXX, 22);
  box([0.0, 0.42, 0.13], [0.06, 0.03, 0.006], M_LED);
  p2 = part({ ax: [1, 0, 0], pv: [0, 0.31, 0], osc: 0.34, of: 0.7, ph: 0.4, pa: p1 });
  box([0, 0.13, 0], [0.11, 0.34, 0.11], M_ORANGE);
  cyl([0, -0.05, 0], 0.07, 0.17, M_DARK, AXX, 20);
  pipe([[0.065, 0.27, 0.04], [0.07, 0.14, 0.06], [0.065, -0.02, 0.045]], 0.011, M_RUBBER);
  p2 = part({ ax: [1, 0, 0], pv: [0, -0.05, 0], osc: 0.45, of: 0.95, ph: 1.6, pa: p2 });
  box([0, -0.19, 0], [0.085, 0.24, 0.085], M_ORANGE);
  cyl([0, -0.33, 0], 0.05, 0.05, M_DARK, null, 18);
  torus(0.042, 0.008, M_LED, TT(I3, [0, -0.36, 0]), 20, 5);
  nozzle(-0.36, 0.04, M_ALU);

  /* U06 designer · 云台检测相机：吊杆 + 水平旋转 + 俯仰 + 遮阳罩 */
  obj({ emit: [0, 0.07, 0.3], ep: 2, top: [0, 0.6, 0], yaw: 0.3, s: 1.18 });
  part();
  cyl([0, 0.585, 0], 0.1, 0.03, M_DARK, null, 22); tube([0, 0.57, 0], [0, 0.32, 0], 0.024, M_PAINT); cyl([0, 0.31, 0], 0.06, 0.04, M_DARK, null, 20);
  p1 = part({ ax: [0, 1, 0], osc: 0.8, of: 0.32 });
  cyl([0, 0.265, 0], 0.07, 0.05, M_PAINT, null, 22);
  box([0, 0.225, 0], [0.32, 0.03, 0.1], M_PAINT);
  box([0.15, 0.13, 0], [0.03, 0.17, 0.08], M_PAINT); box([-0.15, 0.13, 0], [0.03, 0.17, 0.08], M_PAINT);
  part({ ax: [1, 0, 0], pv: [0, 0.1, 0], osc: 0.2, of: 0.5, ph: 1, pa: p1 });
  box([0, 0.1, 0.03], [0.2, 0.15, 0.42], M_PAINT);
  box([0, 0.186, 0.06], [0.24, 0.014, 0.5], M_PAINT);
  box([0, 0.1, -0.185], [0.16, 0.11, 0.02], M_DARK);
  cyl([0, 0.1, 0.25], 0.056, 0.03, M_DARK, AXZ, 20); cyl([0, 0.1, 0.268], 0.045, 0.006, M_GLASS, AXZ, 20);
  box([0.07, 0.155, 0.243], [0.02, 0.012, 0.004], M_LED);
  cyl([0.11, 0.1, 0], 0.03, 0.02, M_ALU, AXX, 14); cyl([-0.11, 0.1, 0], 0.03, 0.02, M_ALU, AXX, 14);
  pipe([[0, 0.1, -0.2], [0, 0.04, -0.26], [0, 0.2, -0.3]], 0.01, M_RUBBER);

  /* U07 scout · 球形侦察无人机：分缝球壳 + 镜头 + 天线 + 侧推 + 旋转传感环 */
  obj({ emit: [0, -0.37, 0], top: [0, 0.44, 0], spin: 0.22, s: 1.1 });
  part();
  sph([0, 0, 0], 0.25, M_PAINT, 32);
  torus(0.252, 0.007, M_DARK, null, 48, 6); torus(0.252, 0.006, M_DARK, TT(AXX), 48, 6); torus(0.252, 0.006, M_DARK, TT(AXZ), 48, 6);
  cyl([0, 0.03, 0.24], 0.08, 0.04, M_DARK, AXZ, 24); cyl([0, 0.03, 0.262], 0.06, 0.006, M_GLASS, AXZ, 24); torus(0.064, 0.006, M_LED, TT(AXZ, [0, 0.03, 0.264]), 24, 5);
  tube([0.1, 0.2, -0.05], [0.16, 0.42, -0.08], 0.007, M_DARK, 6); sph([0.16, 0.42, -0.08], 0.014, M_LED, 10);
  tube([-0.12, 0.19, -0.02], [-0.2, 0.36, -0.04], 0.007, M_DARK, 6);
  [-1, 1].forEach(function (sd) { cyl([sd * 0.3, 0.02, 0], 0.05, 0.12, M_DARK, AXX, 18); lathe([[0.0001, 0.0], [0.04, 0.0], [0.05, -0.04], [0.0001, -0.04]], 14, M_ALU, TT(sd > 0 ? AXX : rotAxis([0, 0, 1], Math.PI / 2), [sd * 0.36, 0.02, 0])); });
  nozzle(-0.235, 0.055, M_ALU);
  part({ ax: [0, 1, 0], sp: 1.4 });
  torus(0.31, 0.011, M_ALU, TT(I3, [0, -0.1, 0]), 56, 6);
  for (k = 0; k < 3; k++) { a = k / 3 * TAU; box([Math.cos(a) * 0.31, -0.1, Math.sin(a) * 0.31], [0.05, 0.04, 0.05], M_DARK); box([Math.cos(a) * 0.335, -0.1, Math.sin(a) * 0.335], [0.012, 0.012, 0.012], M_LED); }

  /* U08 deploy · 喷涂罐组：吊带 + 卧式压力罐 + 压力表 + 阀门手轮 + 分流歧管 */
  obj({ emit: [0, -0.39, 0], top: [0, 0.54, 0], spin: 0.08, yaw: 0.5, s: 1.05 });
  part();
  box([0, 0.535, 0], [0.5, 0.03, 0.08], M_DARK);
  tube([-0.18, 0.52, 0], [-0.18, 0.26, 0], 0.012, M_DARK, 8); tube([0.18, 0.52, 0], [0.18, 0.26, 0], 0.012, M_DARK, 8);
  lathe([[0.0001, 0.36], [0.08, 0.35], [0.13, 0.32], [0.155, 0.27], [0.162, 0.2], [0.162, -0.2], [0.155, -0.27], [0.13, -0.32], [0.08, -0.35], [0.0001, -0.36]], 36, M_PAINT, TT(AXX, [0, 0.1, 0]), true);
  torus(0.166, 0.012, M_DARK, TT(AXX, [-0.18, 0.1, 0]), 36, 6); torus(0.166, 0.012, M_DARK, TT(AXX, [0.18, 0.1, 0]), 36, 6);
  box([-0.05, 0.1, 0.161], [0.12, 0.05, 0.006], M_ORANGE);
  cyl([0.08, 0.12, 0.168], 0.045, 0.02, M_ALU, AXZ, 22); cyl([0.08, 0.12, 0.18], 0.037, 0.004, M_GLASS, AXZ, 22); box([0.09, 0.13, 0.183], [0.026, 0.004, 0.002], M_LED);
  tube([-0.08, 0.26, 0], [-0.08, 0.33, 0], 0.018, M_BRASS, 10);
  tube([0, -0.05, 0], [0, -0.17, 0], 0.024, M_ALU, 12);
  box([0, -0.2, 0], [0.24, 0.06, 0.1], M_DARK);
  nozzle(-0.23, 0.04, M_BRASS);
  [-0.08, 0.08].forEach(function (x) { lathe([[0.0001, -0.23], [0.022, -0.23], [0.018, -0.29], [0.0001, -0.3]], 12, M_BRASS, TT(I3, [x, 0, 0])); });
  part({ ax: [0, 1, 0], pv: [-0.08, 0.35, 0], sp: 0.9 });
  torus(0.055, 0.009, M_ORANGE, TT(I3, [-0.08, 0.35, 0]), 24, 6);
  box([-0.08, 0.35, 0], [0.11, 0.008, 0.012], M_DARK); box([-0.08, 0.35, 0], [0.012, 0.008, 0.11], M_DARK);
})();

/* ---- 总控：大型通信卫星 —— 金箔舱体、白色散热板、三联太阳翼、大口径高增益天线、8 个发射喇叭（各对准一台织机） ---- */
var CLAMP_A = [], PORT_TIP = [];
(function buildMaster() {
  var k, a;
  for (k = 0; k < 8; k++) CLAMP_A.push(Math.PI - Math.PI * (0.12 + 0.76 * k / 7));
  obj({ emit: [0, -0.46, 0.05], top: [0, 0.8, 0], pitch: 0.26, yaw: 0, s: 1 });
  part();
  box([0, 0.05, 0], [0.9, 0.78, 0.7], M_GOLD);
  box([0, 0.08, 0.352], [0.72, 0.56, 0.008], M_PAINT); box([0, 0.08, -0.352], [0.72, 0.56, 0.008], M_PAINT);
  for (k = 0; k < 6; k++) { box([0, -0.16 + k * 0.096, 0.358], [0.7, 0.005, 0.004], M_DARK); box([0, -0.16 + k * 0.096, -0.358], [0.7, 0.005, 0.004], M_DARK); }
  [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (q) { box([q[0] * 0.45, 0.05, q[1] * 0.35], [0.03, 0.8, 0.03], M_ALU); });
  box([0, 0.455, 0], [0.94, 0.035, 0.74], M_PAINT); box([0, -0.355, 0], [0.94, 0.035, 0.74], M_ALU);
  box([0.47, 0.05, 0], [0.012, 0.6, 0.5], M_PAINT); box([-0.47, 0.05, 0], [0.012, 0.6, 0.5], M_PAINT);
  box([-0.2, 0.38, 0.358], [0.16, 0.03, 0.004], M_ORANGE); box([0.28, 0.38, 0.358], [0.04, 0.016, 0.004], M_LED);
  /* 顶部：两面小天线 + 全向天线杆 + 星敏感器 */
  tube([-0.24, 0.47, -0.1], [-0.24, 0.58, -0.1], 0.02, M_ALU, 10);
  lathe([[0.0001, 0.0], [0.06, 0.004], [0.11, 0.016], [0.15, 0.036]], 28, M_PAINT, TT(rotAxis([1, 0, 0], -0.45), [-0.24, 0.6, -0.1]), true);
  tube([-0.24, 0.6, -0.1], [-0.24, 0.7, -0.05], 0.005, M_DARK, 6);
  tube([0.2, 0.47, 0.14], [0.22, 0.56, 0.16], 0.018, M_ALU, 10);
  lathe([[0.0001, 0.0], [0.05, 0.004], [0.09, 0.014], [0.12, 0.03]], 24, M_PAINT, TT(rotAxis([0, 0, 1], 0.4), [0.22, 0.57, 0.16]), true);
  tube([0.36, 0.47, -0.22], [0.36, 0.86, -0.22], 0.008, M_DARK, 6); sph([0.36, 0.87, -0.22], 0.02, M_LED, 10);
  box([-0.36, 0.5, 0.26], [0.08, 0.07, 0.08], M_DARK); cyl([-0.36, 0.5, 0.31], 0.026, 0.02, M_GLASS, AXZ, 12);
  box([0.36, 0.5, 0.26], [0.08, 0.07, 0.08], M_DARK); cyl([0.36, 0.5, 0.31], 0.026, 0.02, M_GLASS, AXZ, 12);
  /* 四角推力器 */
  [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (q) { var x = q[0] * 0.4, z = q[1] * 0.3; lathe([[0.0001, -0.37], [0.03, -0.37], [0.045, -0.44], [0.0001, -0.44]], 12, M_DARK, TT(I3, [x, 0, z])); });
  /* 大口径高增益天线（正前下方） */
  var dir = nrm([0, -0.45, 0.9]), dc = [0, -0.62, 0.58];
  tube([0, -0.37, 0.2], [0, -0.55, 0.45], 0.03, M_ALU, 12); box([0, -0.37, 0.22], [0.12, 0.05, 0.1], M_DARK);
  lathe([[0.0001, 0.0], [0.14, 0.01], [0.28, 0.042], [0.42, 0.094], [0.52, 0.146]], 40, M_PAINT, TT(alignY(dir), dc), true);
  torus(0.52, 0.012, M_ALU, TT(alignY(dir), [dc[0] + dir[0] * 0.146, dc[1] + dir[1] * 0.146, dc[2] + dir[2] * 0.146]), 48, 6);
  var fp = [dc[0] + dir[0] * 0.42, dc[1] + dir[1] * 0.42, dc[2] + dir[2] * 0.42];
  for (k = 0; k < 3; k++) {
    a = k / 3 * TAU; var m = alignY(dir), rimL = [Math.cos(a) * 0.5, 0.14, Math.sin(a) * 0.5];
    var rim = [m[0] * rimL[0] + m[3] * rimL[1] + m[6] * rimL[2] + dc[0], m[1] * rimL[0] + m[4] * rimL[1] + m[7] * rimL[2] + dc[1], m[2] * rimL[0] + m[5] * rimL[1] + m[8] * rimL[2] + dc[2]];
    tube(rim, fp, 0.007, M_DARK, 6);
  }
  lathe([[0.0001, 0.0], [0.04, 0.0], [0.03, -0.07], [0.0001, -0.08]], 14, M_ALU, TT(alignY(dir), fp));
  /* 底部 8 个发射喇叭：每个对准一台织机 */
  for (k = 0; k < 8; k++) {
    a = CLAMP_A[k];
    var hx = Math.cos(a) * 0.36, hz = 0.1 + Math.sin(a) * 0.12;
    cyl([hx, -0.39, hz], 0.03, 0.04, M_ALU, null, 12);
    lathe([[0.022, -0.41], [0.03, -0.41], [0.05, -0.5], [0.044, -0.5]], 14, M_ALU, TT(I3, [hx, 0, hz]));
    sph([hx, -0.47, hz], 0.012, M_LED, 8);
    PORT_TIP.push([hx, -0.52, hz]);
  }
  /* 太阳翼：三联板，整体缓慢对日跟踪 */
  part({ ax: [1, 0, 0], ao: 1.12, osc: 0.1, of: 0.22 });
  [-1, 1].forEach(function (sd) {
    tube([sd * 0.46, 0.06, 0], [sd * 0.68, 0.06, 0], 0.024, M_ALU, 10); box([sd * 0.69, 0.06, 0], [0.04, 0.06, 0.08], M_DARK);
    for (var p = 0; p < 3; p++) {
      var cx = sd * (0.99 + p * 0.6);
      box([cx, 0.06, 0], [0.56, 0.016, 0.52], M_PANEL); box([cx, 0.06, 0], [0.58, 0.009, 0.54], M_ALU);
      if (p < 2) box([cx + sd * 0.3, 0.06, 0], [0.03, 0.03, 0.1], M_DARK);
    }
  });
})();
var MASTER = MO.length - 1;

var MODELS = JOBS.map(function (j) { var m = new MB(); (MODEL_DEFS[j.kind] || MODEL_DEFS.bridge)(m); return compileModel(m, NARROW ? 0.018 : 0.011, 5200, { n: NARROW ? 1 : 2, r: 0.014, fill: NARROW ? 500 : 1100 }); });
var SOLIDS = JOBS.map(function () { return { pos: new Float32Array(3), nrm: new Float32Array(3), att: new Float32Array(4), idx: new Uint16Array(3), n: 1, ni: 0, big: false }; });
var GROUND = buildGround(), CLOUD = buildClouds();
var SLABM = buildSlab();
function curModel() { return MODELS[ST.job]; }

/* =====================================================================
   7. WebGL
   ===================================================================== */
var gl = null;
try { gl = glc.getContext("webgl", { antialias: true, alpha: false, depth: true, premultipliedAlpha: false, powerPreference: "high-performance" }); } catch (e) { gl = null; }
if (!gl) $("glFail").hidden = false;

var PROJ = [
  "uniform vec2 uRes; uniform vec2 uCtr; uniform float uScl; uniform float uCam;",
  "vec2 toScreen(vec3 pv, out float k){ float d = uCam - pv.z; k = uCam / max(d, 0.25); return uCtr + vec2(pv.x, -pv.y) * uScl * k; }",
  "vec4 toClip(vec2 sp){ return vec4(sp.x / uRes.x * 2.0 - 1.0, 1.0 - sp.y / uRes.y * 2.0, 0.0, 1.0); }",
  "mat3 rX(float a){ float c = cos(a), s = sin(a); return mat3(1.0,0.0,0.0, 0.0,c,s, 0.0,-s,c); }",
  "mat3 rY(float a){ float c = cos(a), s = sin(a); return mat3(c,0.0,-s, 0.0,1.0,0.0, s,0.0,c); }",
  "mat3 rZ(float a){ float c = cos(a), s = sin(a); return mat3(c,s,0.0, -s,c,0.0, 0.0,0.0,1.0); }",
  "float sq(float x){ return x * x; }"
].join("\n");

var FS_SOFT = [
  "precision mediump float;",
  "varying vec3 vC; varying float vA; uniform float uLine;",
  "void main(){",
  "  float a = vA;",
  "  if (uLine < 0.5) { vec2 q = gl_PointCoord - 0.5; float d = dot(q, q) * 4.0; a *= exp(-d * 3.2) * step(d, 1.0); }",
  "  gl_FragColor = vec4(vC * a, a);",
  "}"
].join("\n");
var VS_STAR = [
  "precision highp float;",
  "attribute vec4 aS;",
  "uniform float uTime, uDpr;",
  "varying vec3 vC; varying float vA;",
  "void main(){",
  "  gl_Position = vec4(aS.x * 2.0 - 1.0, 1.0 - aS.y * 2.0, 0.0, 1.0);",
  "  vA = (0.05 + 0.22 * fract(aS.w * 7.13)) * (0.6 + 0.4 * sin(uTime * (0.4 + fract(aS.w * 3.7)) + aS.w * 50.0));",
  "  vC = vec3(0.78, 0.86, 1.0);",
  "  gl_PointSize = aS.z * uDpr;",
  "}"
].join("\n");
/* 织造台点线层：只画还没织到的「蓝图虚线」、织造前沿的火花，以及收网时飞散的粒子；地面等高线在落点处被照亮 */
var VS_PRJ = [
  "precision highp float;",
  "attribute vec3 aP; attribute vec4 aM;",
  "uniform float uTime, uDpr, uPt, uVerify, uDel, uDis, uFocus, uGround, uFade;",
  "uniform mediump float uLine;",
  "uniform float uProg[8]; uniform vec3 uCol[8];",
  "uniform vec3 uHP[8]; uniform vec3 uHC[8];",
  "uniform mat3 uView;",
  PROJ,
  "varying vec3 vC; varying float vA;",
  "void main(){",
  "  vec3 p = aP;",
  "  float tw = 0.55 + 0.45 * sin(uTime * (1.3 + aM.z * 4.0) + aM.z * 70.0);",
  "  if (uGround > 1.5) {",
  "    int hi = int(aM.x + 0.5); vec3 H = uHP[hi]; float w = clamp(H.y, 0.0, 1.4);",
  "    float an = uTime * (0.5 + aM.y * 0.9) + aM.z * 6.283;",
  "    vec2 o = aP.xz + vec2(cos(an), sin(an)) * 0.01 * (1.0 + aM.y);",
  "    float sc = 0.85 + 0.5 * w;",
  "    vec3 pos = vec3(clamp(H.x + o.x * sc, -2.4, 2.4), aP.y * (0.3 + 0.8 * w), clamp(H.z + o.y * sc, -1.24, 1.24));",
  "    vec3 pv = uView * pos; float k; vec2 sp = toScreen(pv, k); gl_Position = toClip(sp);",
  "    vec2 rq = aP.xz / vec2(0.15, 0.09); float fall = exp(-dot(rq, rq) * 0.5);",
  "    vC = mix(uHC[hi], vec3(1.0), 0.12 + 0.55 * fall * clamp(w - 0.3, 0.0, 1.0));",
  "    vA = w * (0.25 + 0.95 * tw) * (0.25 + 0.85 * fall) * uFade;",
  "    gl_PointSize = uPt * uDpr * k * (0.45 + aM.z * 1.1 + fall * 0.9);",
  "    return;",
  "  }",
  "  if (uGround > 0.5) {",
  "    float g = 0.0; vec3 gc = vec3(0.0);",
  "    for (int i = 0; i < 8; i++) { vec2 d = p.xz - uHP[i].xz; float w = exp(-dot(d, d) * 7.5) * uHP[i].y; g += w; gc += uHC[i] * w; }",
  "    vec3 pv = uView * p; float k; vec2 sp = toScreen(pv, k); gl_Position = toClip(sp);",
  "    float gg = clamp(g, 0.0, 1.6);",
  "    vec3 hc = gc / max(g, 0.0001);",
  "    float depthF = 0.6 + 0.4 * clamp(pv.z * 0.5 + 0.5, 0.0, 1.0);",
  "    if (uLine > 0.5) {",
  "      vC = mix(vec3(0.82, 0.86, 0.94), hc, clamp(gg * 0.7, 0.0, 0.85));",
  "      vA = (0.3 + 0.45 * gg) * depthF * uFade;",
  "      gl_PointSize = 1.0;",
  "    } else {",
  "      vC = mix(vec3(0.9, 0.93, 1.0), mix(hc, vec3(1.0), 0.25), clamp(gg, 0.0, 1.0));",
  "      vA = (0.18 + 0.32 * tw + gg * (0.9 + 0.6 * tw)) * depthF * uFade;",
  "      gl_PointSize = uPt * uDpr * k * (0.45 + aM.z * 0.7 + gg * (0.9 + aM.z));",
  "    }",
  "    return;",
  "  }",
  "  int si = int(aM.x + 0.5);",
  "  float pr = uProg[si];",
  "  float o = aM.y;",
  "  float lim = min(pr, 1.0 - uDis * 1.05);",
  "  float rev = smoothstep(o - 0.012, o, lim);",
  "  float front = (pr > 0.001 && pr < 0.999) ? exp(-sq((pr - o) * 55.0)) * step(o, pr + 0.01) : 0.0;",
  "  vec3 pos = p;",
  "  float lost = clamp((o - (1.0 - uDis * 1.05)) * 8.0, 0.0, 1.0) * step(0.001, uDis);",
  "  pos += vec3((aM.z - 0.5) * 0.6, 0.25 + aM.z * 0.8, (fract(aM.z * 7.31) - 0.5) * 0.6) * lost * uDis;",
  "  pos.y += uDel * 0.03;",
  "  vec3 pv = uView * pos; float k; vec2 sp = toScreen(pv, k); gl_Position = toClip(sp);",
  "  vec3 sc = uCol[si];",
  "  float vb = uVerify > -1.0 ? exp(-sq((p.y - uVerify) * 12.0)) : 0.0;",
  "  float isFill = step(2.5, aM.w), isScat = step(1.5, aM.w) * (1.0 - isFill);",
  "  vec3 woven = mix(sc, vec3(1.0), 0.42 + 0.2 * tw);",
  "  vec3 c = mix(vec3(0.55, 0.68, 0.9), woven, rev);",
  "  c = mix(c, vec3(1.0, 0.96, 0.88), clamp(front + vb * 0.7 + uDel * 0.3, 0.0, 1.0));",
  "  float ghost = step(aM.z, 0.3) * 0.08 * (1.0 - rev) * (1.0 - isFill) * (1.0 - isScat);",
  "  float body = rev * (0.5 + 0.38 * tw) * mix(1.0, 0.55, isScat) * mix(1.0, 0.42, isFill);",
  "  float a = ghost + body + front * 1.1 + vb * 0.6 * rev + uDel * 0.22 * rev + lost * 0.9;",
  "  float foc = uFocus < 0.0 ? 1.0 : (abs(aM.x - uFocus) < 0.5 ? 1.3 : 0.25);",
  "  float depthF = 0.6 + 0.4 * clamp(pv.z * 0.5 + 0.5, 0.0, 1.0);",
  "  a *= foc * depthF * uFade;",
  "  if (uLine > 0.5) a = ((1.0 - rev) * 0.09 + rev * 0.2) * foc * uFade * (1.0 - uDis);",
  "  vC = c; vA = a;",
  "  gl_PointSize = uPt * uDpr * k * (0.62 + aM.z * 0.8 + front * 1.8) * mix(1.0, 0.75, isFill);",
  "}"
].join("\n");
/* 织造台薄板：半透明的灰色玻璃板，后方略亮、前缘有一条亮边 */
var VS_PLANE = [
  "precision highp float;",
  "attribute vec3 aP;",
  "uniform mat3 uView;",
  PROJ,
  "varying vec3 vW;",
  "void main(){ vec3 pv = uView * aP; float k; vec2 sp = toScreen(pv, k); gl_Position = toClip(sp); vW = aP; }"
].join("\n");
var FS_PLANE = [
  "precision mediump float;",
  "varying vec3 vW; uniform float uDel;",
  "void main(){",
  "  float zf = clamp(0.5 - vW.z / 2.56, 0.0, 1.0);",
  "  float edge = max(1.0 - smoothstep(0.0, 0.035, 1.28 - abs(vW.z)), 1.0 - smoothstep(0.0, 0.035, 2.44 - abs(vW.x)));",
  "  float a = 0.15 + 0.13 * zf + edge * 0.3 + uDel * 0.04;",
  "  vec3 c = mix(vec3(0.6, 0.62, 0.68), vec3(0.8, 0.82, 0.88), zf);",
  "  gl_FragColor = vec4(c * a, a);",
  "}"
].join("\n");

/* 公共光照：钥匙光（左上暖白）+ 补光（右侧冷蓝）+ 天/地半球环境光 + 粗糙高光，线性计算后做 gamma */
var LIGHT = [
  "float h3(vec3 p){ return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }",
  "vec3 shade(vec3 n, vec3 alb, float gs, float sh){",
  "  vec3 Lk = normalize(vec3(-0.55, 0.72, 0.45)), Lf = normalize(vec3(0.75, 0.15, 0.55)), Vv = vec3(0.0, 0.0, 1.0);",
  "  float dk = max(dot(n, Lk), 0.0), df = max(dot(n, Lf), 0.0), hemi = 0.5 + 0.5 * n.y;",
  "  vec3 amb = mix(vec3(0.035, 0.04, 0.05), vec3(0.17, 0.18, 0.21), hemi);",
  "  float sk = pow(max(dot(n, normalize(Lk + Vv)), 0.0), sh) * gs, sf = pow(max(dot(n, normalize(Lf + Vv)), 0.0), sh) * gs * 0.4;",
  "  float rim = pow(1.0 - abs(n.z), 4.0);",
  "  return alb * (amb + vec3(1.0, 0.96, 0.9) * dk * 1.25 + vec3(0.55, 0.65, 0.85) * df * 0.4) + vec3(1.0, 0.97, 0.92) * sk + vec3(0.7, 0.8, 1.0) * sf + rim * vec3(0.25, 0.32, 0.45) * 0.22;",
  "}"
].join("\n");

/* 机械：写实材质（深色金属 / 喷涂灰 / 指示灯 / 玻璃 / 太阳能板 / 橡胶 / 金箔 / 工业橙 / 铝 / 黄铜） */
var VS_MESH = [
  "precision highp float;",
  "attribute vec3 aP; attribute vec3 aN; attribute float aMat;",
  "uniform mat3 uObj, uPR; uniform vec3 uPT;",
  "uniform vec2 uRes; uniform vec2 uCtr; uniform float uScl; uniform float uCam;",
  "varying vec3 vN; varying vec3 vL; varying float vMat;",
  "void main(){",
  "  vec3 p = uPR * aP + uPT;",
  "  vec3 pv = uObj * p;",
  "  float k = uCam / max(uCam - pv.z, 0.25);",
  "  vec2 sp = uCtr + vec2(pv.x, -pv.y) * uScl * k;",
  "  gl_Position = vec4(sp.x / uRes.x * 2.0 - 1.0, 1.0 - sp.y / uRes.y * 2.0, clamp(-pv.z * 0.1, -0.99, 0.99), 1.0);",
  "  vN = uObj * (uPR * aN); vL = aP; vMat = aMat;",
  "}"
].join("\n");
var FS_MESH = [
  "precision mediump float;",
  "varying vec3 vN; varying vec3 vL; varying float vMat;",
  "uniform vec3 uAcc; uniform float uAct, uTime, uFade;",
  LIGHT,
  "void main(){",
  "  vec3 n = normalize(vN); if (!gl_FrontFacing) n = -n;",
  "  float m = vMat; vec3 alb = vec3(0.3); float gs = 0.25, sh = 24.0; vec3 em = vec3(0.0);",
  "  if (m < 0.5) { alb = vec3(0.1, 0.105, 0.115); gs = 0.3; sh = 30.0; }",
  "  else if (m < 1.5) { alb = vec3(0.5, 0.51, 0.53); gs = 0.16; sh = 14.0; }",
  "  else if (m < 2.5) { alb = vec3(0.0); em = uAcc * (1.1 + 1.6 * uAct) + 0.2; }",
  "  else if (m < 3.5) { alb = vec3(0.012, 0.016, 0.024); gs = 0.9; sh = 90.0; em = uAcc * 0.04; }",
  "  else if (m < 4.5) { alb = vec3(0.025, 0.045, 0.11); gs = 0.6; sh = 60.0; float g = max(step(0.93, fract(vL.x * 11.0)), step(0.9, fract(vL.z * 7.0))); alb = mix(alb, vec3(0.32, 0.35, 0.4), g); }",
  "  else if (m < 5.5) { alb = vec3(0.03, 0.03, 0.035); gs = 0.08; sh = 10.0; }",
  "  else if (m < 6.5) { float c = h3(floor(vL * 42.0)); alb = vec3(0.6, 0.42, 0.13) * (0.62 + 0.6 * c); gs = 0.75; sh = 34.0; }",
  "  else if (m < 7.5) { alb = vec3(0.72, 0.3, 0.05); gs = 0.2; sh = 18.0; }",
  "  else if (m < 8.5) { alb = vec3(0.6, 0.62, 0.65); gs = 0.45; sh = 40.0; }",
  "  else { alb = vec3(0.55, 0.38, 0.15); gs = 0.55; sh = 40.0; }",
  "  alb *= 1.0 + (h3(floor(vL * 230.0)) - 0.5) * 0.07;",
  "  vec3 col = shade(n, alb, gs, sh);",
  "  col += alb * uAcc * max(-n.y, 0.0) * (0.3 + 0.55 * uAct);",
  "  col += em;",
  "  col = pow(max(col, vec3(0.0)), vec3(0.4545));",
  "  gl_FragColor = vec4(col * uFade, uFade);",
  "}"
].join("\n");

/* 织造台实体：石板 + 项目模型（细管 / 面）。已织部分是真实的混凝土/钢材质，前沿熔融发光、刚织好的部分慢慢冷却 */
var VS_SOLID = [
  "precision highp float;",
  "attribute vec3 aP; attribute vec3 aN; attribute vec4 aA;",
  "uniform mat3 uView; uniform mediump float uDel;",
  "uniform float uProg[8]; uniform vec3 uCol[8];",
  PROJ,
  "varying vec3 vN; varying vec3 vW; varying vec4 vA; varying float vPr; varying vec3 vC;",
  "void main(){",
  "  int si = int(aA.x + 0.5);",
  "  vPr = aA.z > 1.5 ? 2.0 : uProg[si];",
  "  vC = aA.z > 1.5 ? vec3(0.5) : uCol[si];",
  "  vec3 p = aP; if (aA.z < 1.5) p.y += uDel * 0.03;",
  "  vec3 pv = uView * p; float k; vec2 sp = toScreen(pv, k); gl_Position = toClip(sp); gl_Position.z = clamp(-pv.z * 0.1, -0.99, 0.99);",
  "  vN = uView * aN; vW = aP; vA = aA;",
  "}"
].join("\n");
var FS_SOLID = [
  "precision mediump float;",
  "varying vec3 vN; varying vec3 vW; varying vec4 vA; varying float vPr; varying vec3 vC;",
  "uniform float uTime, uVerify, uDel, uDis, uFocus;",
  "uniform vec3 uHP[4]; uniform vec3 uHC[4];",
  LIGHT,
  "void main(){",
  "  float o = vA.y; bool slab = vA.z > 1.5; float lim = vPr;",
  "  if (!slab) { lim = min(lim, 1.0 - uDis * 1.05); if (o > lim + 0.0005) discard; }",
  "  vec3 n = normalize(vN); if (!gl_FrontFacing) n = -n;",
  "  vec3 col; vec3 em = vec3(0.0);",
  "  if (slab) {",
  "    vec3 alb = vec3(0.05, 0.055, 0.065);",
  "    if (vW.y > -0.001) {",
  "      float gx = 1.0 - smoothstep(0.0, 0.006, abs(fract(vW.x * 4.0) - 0.5) - 0.494);",
  "      float gz = 1.0 - smoothstep(0.0, 0.006, abs(fract(vW.z * 4.0) - 0.5) - 0.494);",
  "      alb += vec3(0.018, 0.022, 0.03) * max(gx, gz);",
  "      alb *= 0.9 + 0.2 * h3(floor(vW * 60.0));",
  "      for (int i = 0; i < 4; i++) { vec2 d = vW.xz - uHP[i].xz; float w = exp(-dot(d, d) * 16.0) * uHP[i].y; em += uHC[i] * w * 0.28; }",
  "    } else { alb = vec3(0.035, 0.04, 0.05); em = vec3(0.05, 0.03, 0.09) * smoothstep(-0.14, -0.02, vW.y) * 0.6; }",
  "    col = shade(n, alb, 0.35, 40.0) + em;",
  "  } else {",
  "    vec3 alb = mix(vec3(0.44, 0.45, 0.48), vC, 0.1);",
  "    if (vA.z > 0.5) alb = mix(vec3(0.075, 0.08, 0.095), vC * 0.25, 0.15);",
  "    alb *= 1.0 + (h3(floor(vW * 140.0)) - 0.5) * 0.12;",
  "    col = shade(n, alb, vA.z > 0.5 ? 0.6 : 0.3, vA.z > 0.5 ? 60.0 : 26.0);",
  "    float age = lim - o;",
  "    float front = lim < 0.999 ? exp(-age * age * 4000.0) : 0.0;",
  "    float warm = lim < 0.999 ? exp(-age * 16.0) : 0.0;",
  "    float fk = vA.z > 0.5 ? 0.35 : 1.0;",
  "    col += (vC * warm * 0.45 + mix(vC, vec3(1.0, 0.95, 0.85), 0.5) * front * 2.2) * fk;",
  "    if (uVerify > -1.0) { float vq = (vW.y - uVerify) * 14.0; col += vec3(0.45, 0.72, 1.0) * exp(-vq * vq) * 0.8; }",
  "    col += uDel * vec3(0.1, 0.16, 0.24) * (0.5 + 0.5 * sin(uTime * 4.0 + vW.y * 10.0));",
  "    if (uFocus >= 0.0 && abs(vA.x - uFocus) > 0.5) col *= 0.35;",
  "  }",
  "  col = pow(max(col, vec3(0.0)), vec3(0.4545));",
  "  gl_FragColor = vec4(col, 1.0);",
  "}"
].join("\n");

/* 喷射光丝：每根丝是一条屏幕空间的光带，横向高斯光晕 + 白热芯，沿丝快速冲刷的「喷射」光团 */
var VS_STRAND = [
  "precision highp float;",
  "attribute vec2 aXY; attribute vec4 aS; attribute vec4 aC;",
  "uniform vec2 uRes;",
  "varying vec4 vS; varying vec4 vC;",
  "void main(){ gl_Position = vec4(aXY.x / uRes.x * 2.0 - 1.0, 1.0 - aXY.y / uRes.y * 2.0, 0.0, 1.0); vS = aS; vC = aC; }"
].join("\n");
var FS_STRAND = [
  "precision mediump float;",
  "varying vec4 vS; varying vec4 vC; uniform float uTime;",
  "void main(){",
  "  float v = vS.y, u = vS.x, d = vS.z, sd = vS.w;",
  "  float base = min(vC.a, 1.0), las = clamp(vC.a - 1.0, 0.0, 1.0);",
  "  float halo = exp(-v * v * 3.5), core = exp(-v * v * 30.0), hot = exp(-v * v * 160.0);",
  "  float wave = 0.5 + 0.5 * sin((d - uTime * (60.0 + 40.0 * sd + las * 240.0)) / (36.0 + sd * 40.0));",
  "  float per = 200.0 + sd * 220.0, ph = fract((uTime * (180.0 + las * 480.0) - d) / per + sd * 5.0);",
  "  float pulse = smoothstep(0.0, 0.05, ph) * pow(1.0 - ph, 5.0);",
  "  float src = exp(-d / (16.0 + las * 26.0)), endF = exp(-(1.0 - u) * 28.0);",
  "  float flick = 0.85 + 0.15 * sin(uTime * 43.0 + sd * 31.0);",
  "  float a = base * (halo * (0.05 + 0.04 * wave) + core * (0.2 + 0.14 * wave + 0.25 * pulse) + hot * 0.12 + (halo * 0.25 + core * 0.4) * src + (halo * 0.2 + core * 0.3) * endF);",
  "  a += las * flick * (halo * (0.1 + 0.25 * pulse) + core * (0.45 + 0.7 * pulse) + hot * 0.9 + (halo * 0.7 + core) * (src * 1.3 + endF * 0.8));",
  "  vec3 col = mix(vC.rgb, vec3(1.0), clamp(hot * (0.3 + 0.55 * las) + src * 0.45 * las + pulse * hot * 0.5, 0.0, 1.0)) * a;",
  "  gl_FragColor = vec4(col, a);",
  "}"
].join("\n");

var P_STAR, P_PRJ, P_MESH, P_SOLID, P_STRAND, P_PLANE, B = {}, STAR_N = 0, EXT32 = null;
function glSetup() {
  function shd(type, src) { var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error(gl.getShaderInfoLog(s)); return s; }
  function prog(vs, fs) { var p = gl.createProgram(); gl.attachShader(p, shd(gl.VERTEX_SHADER, vs)); gl.attachShader(p, shd(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) console.error(gl.getProgramInfoLog(p)); p.u = {}; p.a = {}; return p; }
  EXT32 = gl.getExtension("OES_element_index_uint");
  P_STAR = prog(VS_STAR, FS_SOFT); P_PRJ = prog(VS_PRJ, FS_SOFT); P_MESH = prog(VS_MESH, FS_MESH); P_SOLID = prog(VS_SOLID, FS_SOLID); P_STRAND = prog(VS_STRAND, FS_STRAND); P_PLANE = prog(VS_PLANE, FS_PLANE);
  var i;
  R = mulberry32(4242);
  MO.forEach(function (o) { o.bP = gbuf(new Float32Array(o.V)); o.bN = gbuf(new Float32Array(o.N)); o.bM = gbuf(new Float32Array(o.M)); o.bI = gibuf(new Uint16Array(o.I)); });
  STAR_N = NARROW ? 380 : 900;
  var sv = new Float32Array(STAR_N * 4);
  for (i = 0; i < STAR_N; i++) { sv[i * 4] = R(); sv[i * 4 + 1] = R(); sv[i * 4 + 2] = 0.8 + Math.pow(R(), 4) * 2.2; sv[i * 4 + 3] = R(); }
  B.sv = gbuf(sv);
  B.gP = gbuf(GROUND.pos); B.gM = gbuf(GROUND.meta); B.gI = gibuf(GROUND.idx);
  B.cP = gbuf(CLOUD.pos); B.cM = gbuf(CLOUD.meta);
  B.pl = gbuf(new Float32Array([-2.44, 0, -1.28, 2.44, 0, -1.28, -2.44, 0, 1.28, 2.44, 0, 1.28]));
  B.lP = gbuf(SLABM.pos); B.lN = gbuf(SLABM.nrm); B.lA = gbuf(SLABM.att); B.lI = gibuf(SLABM.idx);
  B.mP = gbuf(MODELS[0].pos, gl.DYNAMIC_DRAW); B.mM = gbuf(MODELS[0].meta, gl.DYNAMIC_DRAW); B.mI = gibuf(MODELS[0].idx, gl.DYNAMIC_DRAW);
  B.sP = gbuf(SOLIDS[0].pos, gl.DYNAMIC_DRAW); B.sN = gbuf(SOLIDS[0].nrm, gl.DYNAMIC_DRAW); B.sA = gbuf(SOLIDS[0].att, gl.DYNAMIC_DRAW); B.sI = gibuf(SOLIDS[0].idx, gl.DYNAMIC_DRAW);
  B.str = gl.createBuffer(); B.strI = gl.createBuffer();
  gl.disable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
}
function gbuf(data, usage) { var b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, usage || gl.STATIC_DRAW); return b; }
function gibuf(data, usage) { var b = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data, usage || gl.STATIC_DRAW); return b; }
function uploadModel() {
  if (!gl) return;
  var m = curModel(), s = SOLIDS[ST.job];
  gl.bindBuffer(gl.ARRAY_BUFFER, B.mP); gl.bufferData(gl.ARRAY_BUFFER, m.pos, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, B.mM); gl.bufferData(gl.ARRAY_BUFFER, m.meta, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, B.mI); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.idx, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, B.sP); gl.bufferData(gl.ARRAY_BUFFER, s.pos, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, B.sN); gl.bufferData(gl.ARRAY_BUFFER, s.nrm, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, B.sA); gl.bufferData(gl.ARRAY_BUFFER, s.att, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, B.sI); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, s.idx, gl.DYNAMIC_DRAW);
}
function U(p, n) { if (!(n in p.u)) p.u[n] = gl.getUniformLocation(p, n); return p.u[n]; }
function attr(p, name, b, size, stride, off) { if (!(name in p.a)) p.a[name] = gl.getAttribLocation(p, name); var loc = p.a[name]; if (loc < 0) return; gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride || 0, off || 0); }
function unbindAll() { for (var i = 0; i < 8; i++) gl.disableVertexAttribArray(i); }
function setProj(p, cx, cy, s) {
  gl.uniform2f(U(p, "uRes"), glc.width, glc.height);
  gl.uniform2f(U(p, "uCtr"), cx * L.dpr, cy * L.dpr);
  gl.uniform1f(U(p, "uScl"), s * L.dpr);
  gl.uniform1f(U(p, "uCam"), CAM);
}

/* =====================================================================
   8. 布局：总控机械在中栏顶部正中，8 台织机挂在下方一排，织位卡在中部，织造台在底部
   ===================================================================== */
var CAM = 6.0, zoom = 1, yawDrag = 0, pitchDrag = 0, yawVel = 0, pitchVel = 0;
var MODES = [{ zh: "环绕", pitch: 0.42, sway: 0.6 }, { zh: "正视", pitch: 0.14, sway: 0 }, { zh: "俯瞰", pitch: 0.98, sway: 0.3 }];
var modeI = 0, pitchBase = 0.42, swayT = 0;
var L = { w: 1, h: 1, dpr: 1, bs: 0.5, frX: 0, frY: 0, narrow: false, core: { x: 0, y: 0, S: 60 }, stg: { x: 0, y: 0, S: 150 }, sp: [], spS: 0.8, cards: [], beamY: 0, beamX0: 0, beamX1: 0, slab: [], labs: false };
var fx = fxc.getContext("2d"), appR = null;
var TINT = AGENTS.map(function (a) { return tint(a.c, 0.4); });

function rel(el) { var r = el.getBoundingClientRect(); return { x: r.left - appR.left, y: r.top - appR.top, w: r.width, h: r.height }; }
function layout() {
  if (host.hidden || host.clientWidth < 2) return;
  appR = host.getBoundingClientRect();
  L.w = Math.max(1, appR.width); L.h = Math.max(1, appR.height);
  L.narrow = L.w < 760 || L.w / L.h < 1.05;
  /* 12 号粗体字体会让 min-content 变宽，columns 网格默认 auto 会横向撑破；minmax(0,1fr) 钉住三栏 */
  if (mid && !mid.style.gridTemplateColumns) mid.style.gridTemplateColumns = "360px minmax(0,1fr) 420px";
  /* 宿主没给高度（iframe/flex 内 100vh 失效、min-height 可能为 0）时按宽度取 16:9，底部越界也回收，宁可内部留白也不能整屏看不见 */
  if (L.h < 200) { var hs = Math.round(L.w * 9 / 16); host.style.height = hs + "px"; host.style.minHeight = "0"; appR = host.getBoundingClientRect(); L.h = Math.max(1, appR.height); }
  else if (appR.bottom > window.innerHeight && window.innerHeight > 240) { host.style.height = Math.max(240, window.innerHeight - appR.top - 12) + "px"; host.style.minHeight = "0"; appR = host.getBoundingClientRect(); L.h = Math.max(1, appR.height); }
  nr.classList.toggle("narrow", L.narrow);
  var fr = fitIn.getBoundingClientRect();
  L.bs = Math.min(fr.width / 1920, fr.height / 1080) || 0.2;
  board.style.width = (fr.width / L.bs) + "px"; board.style.height = (fr.height / L.bs) + "px";
  board.style.setProperty("--s", L.bs);
  L.frX = fr.left - appR.left; L.frY = fr.top - appR.top;
  L.dpr = Math.min(window.devicePixelRatio || 1, L.narrow ? 1.5 : 1.75);
  glc.width = Math.round(L.w * L.dpr); glc.height = Math.round(L.h * L.dpr);
  fxc.width = glc.width; fxc.height = glc.height;
  var i;
  if (!L.narrow) {
    var mx = mid.offsetLeft, mw = mid.offsetWidth, bs = L.bs;
    var B2 = function (bx, by) { return [L.frX + bx * bs, L.frY + by * bs]; };
    var cc = B2(mx + mw / 2, 146);
    L.core = { x: cc[0], y: cc[1], S: 70 * bs };
    L.spS = 0.92 * bs; L.uS = 61 * bs;
    for (i = 0; i < 8; i++) { var p = B2(mx + SPF[i][0] * mw, SPF[i][1]); L.sp[i] = { x: p[0], y: p[1] }; }
    L.cards = cardEls.map(function (c) { return rel(c.el); });
    var lr = rel(loomBox);
    L.beamY = lr.y - 9 * bs; L.beamX0 = lr.x - 10 * bs; L.beamX1 = lr.x + lr.w + 10 * bs;
    var sc = B2(mx + mw / 2, mid.offsetHeight - 142);
    L.stg = { x: sc[0], y: sc[1], S: Math.min(mw * 0.158, 178) * bs };
    for (i = 0; i < 8; i++) L.slab[i] = rel(SLAB[i].el);
    L.labs = true;
  } else {
    var w = L.w, h = L.h;
    L.core = { x: w / 2, y: 74 + h * 0.08, S: Math.min(w, h) * 0.07 };
    L.spS = clamp(w / 900, 0.36, 0.6); L.uS = 52 * L.spS;
    for (i = 0; i < 8; i++) L.sp[i] = { x: w * (0.09 + i * 0.117), y: L.core.y + L.core.S * 2.4 + (i % 2 ? 0 : 22 * L.spS) + 16 };
    var n = job().secs.length, x0 = w * 0.07, bw = w * 0.86 / n;
    L.cards = []; for (i = 0; i < n; i++) L.cards.push({ x: x0 + i * bw + 2, y: h * 0.45, w: bw - 4, h: 0 });
    L.beamY = h * 0.45; L.beamX0 = x0; L.beamX1 = w - x0;
    L.stg = { x: w / 2, y: h * 0.74, S: Math.min(w * 0.18, h * 0.12) };
    L.labs = false;
  }
}

/* 视角：环绕（轻摆）/ 正视 / 俯瞰；拖动可转 */
var VIEW = mRotX(0.42);
function viewMat(dt) {
  var md = MODES[modeI];
  swayT += dt * (RM ? 0 : 1);
  pitchBase += (md.pitch - pitchBase) * Math.min(1, dt * 2.5);
  var pitch = clamp(pitchBase + pitchDrag, -0.1, 1.3);
  var yaw = Math.sin(swayT * 0.11) * md.sway + yawDrag;
  return mMul(mRotX(pitch), mRotY(yaw));
}
function projStage(v) {
  var pv = mApply(VIEW, v), k = CAM / Math.max(CAM - pv[2], 0.25), S = L.stg.S * zoom;
  return [L.stg.x + pv[0] * S * k, L.stg.y - pv[1] * S * k, pv[2]];
}

/* =====================================================================
   9. 状态机：下达 → 吐丝 → 织网（3 路并行）→ 校验 → 交付 → 收网
   ===================================================================== */
var PHASES = ["dispatch", "spin", "weave", "verify", "deliver", "unravel"];
var PD = { dispatch: 2.8, spin: 2.3, verify: 2.8, deliver: 3.0, unravel: 2.2 };
var ST = { job: 0, ph: 0, t: 0, prog: [], start: [], dur: [], doneF: [], startF: [], grow: 0, desc: 0, verY: -9, del: 0, dis: 0, pulse: -1, focus: -1, focusT: 0, jobT0: 0, weaveT: 14, cardsOn: 0, tension: 0.4, evv: 0 };
var now = 0;
/* 已经进过事件流的 id：宿主每 2 秒重推整份列表，靠它只补新事件 */
var seenEv = Object.create(null);
var LIVE_EVENTS = [];
function job() { return JOBS[ST.job]; }
function phDur(k) { return k === "weave" ? ST.weaveT : PD[k]; }
function planJob() {
  var n = job().secs.length, rr = mulberry32(300 + ST.job * 13 + Math.floor(Math.random() * 1000)), mx = 0, i;
  ST.prog = []; ST.start = []; ST.dur = []; ST.doneF = []; ST.startF = [];
  for (i = 0; i < n; i++) {
    ST.prog.push(0); ST.doneF.push(0); ST.startF.push(0);
    ST.start.push(0.15 + i * 1.5 + rr() * 0.35); ST.dur.push(4.1 + rr() * 1.4);
    mx = Math.max(mx, ST.start[i] + ST.dur[i]);
  }
  ST.weaveT = mx + 0.5;
}
/* 实时请求项目：工位 0 是进行中，工位 1..4 是已交付（最新在前），全部来自宿主推送的真实事件 */
function liveJob() { return JOBS[0] || job(); }
/* 阶段由耗时与结果回推（用量库里只有这两列）：失败→校验、≥30s→织网、≥5s→吐丝、其余→下达 */
var EV_STAGES = ["dispatch", "spin", "weave", "verify"];
function evStage(ev) { return EV_STAGES[clamp(Number(ev && ev.stage) || 0, 0, 3)]; }
/* 最近 3 条真实事件进滚动条；没有真实事件时返回空数组，由组件自己的演示数据兜底 */
function evRows() {
  if (!ST.evv) return null;
  /* 每次刷新都按最新一条重建，否则先到的旧事件会一直钉在滚动条上 */
  return (LIVE_EVENTS || []).slice(0, 3).map(function (r) {
    var en = evStage(r).toUpperCase(), tag = r.ok ? "OK" : "FAIL";
    return { id: r.id, job: "FLOW-" + r.id, ag: gwText(r.account, "账号"), task: gwTrunc(gwText(r.quotaModel || r.model, "模型") + " · " + gwText(r.client, "调用端"), 22), st: pad(r.stage + 1, 2), en: en, tag: tag, stage: r.stage, credit: Number(r.credit) || 0, ok: r.ok };
  });
}
/* 织造台进度全部来自真实用量（组件里剩下的硬编码节奏只作缺省数据时的兜底，一旦有真实事件就整体顶掉）：
   已交付笔数 = 今日成功 - 今日请求（成功后即出事件），结点 = 今日请求总量 */
function liveProgress() {
  var reqs = Math.max(0, Number(TEL.knots) || 0), deliv = Math.max(0, Number(TEL.deliv) || 0);
  var nsec = (liveJob().secs || []).length;
  return { done: deliv, pending: Math.max(0, reqs - deliv), total: reqs, p: reqs ? clamp(deliv / reqs, 0, 1) : 0, knots: reqs, secs: Math.min(reqs, nsec || reqs), live: reqs };
}
/* 实时分支：按机组下标取当前真实事件（机组数组按模型名映射，每格 ag 指向对应模型机组） */
function secOfLiveAgent(a) {
  var secs = liveJob().secs || [];
  for (var i = 0; i < secs.length; i++) if (secs[i] && secs[i].ag === "model-" + a) return i;
  return -1;
}
function secOfAgent(a) { var s = job().secs; for (var i = 0; i < s.length; i++) if (AGI[s[i].ag] === a) return i; return -1; }
function enterPhase() {
  if (ST.evv) return;
  var k = PHASES[ST.ph], j = job();
  if (k === "dispatch") { ST.pulse = 0; log(null, "DISPATCH", "下达 " + j.id + " " + j.title + " · " + j.secs.length + " 个织片"); }
  if (k === "spin") log(null, "SPIN", "机组吐丝 · 挂上 " + j.secs.length + " 个织位");
  if (k === "weave") log(null, "WEAVE", "开始织网 · 3 路并行");
  if (k === "verify") log(AGI[j.check], "VERIFY", "全网校验 · " + fmt(curModel().n) + " 个结点");
  if (k === "deliver") { ST.pulse = 0; log(null, "DELIVER", "交付 " + j.id + " " + j.title + " ✓"); addDelivery(j); }
  if (k === "unravel") log(null, "RESET", "收网 · 准备下一个项目");
  codePhase(k);
}
function addDelivery(j) {
  if (ST.evv) return;
  DELIV.unshift({ t: hms().slice(0, 5), id: j.id, title: j.title, d: mmss((now - ST.jobT0) * 5), fresh: true });
  if (DELIV.length > 4) DELIV.length = 4;
  renderDeliv();
}
function nextJob() {
  ST.job = (ST.job + 1) % JOBS.length;
  ST.ph = 0; ST.t = 0; ST.jobT0 = now;
  DROPS.length = 0; SPL.length = 0;
  /* 真实模式下只靠 2 秒轮询重排，不按动画过场换项目 */
  planJob(); uploadModel(); syncCols(); if (!ST.evv) { buildJobDom(); buildStrands(); enterPhase(); }
}
function startSec(i) { var s = job().secs[i]; ST.startF[i] = 1; log(AGI[s.ag], "WEAVE", pad(i + 1, 2) + " " + s.n + " ← " + s.task); codeSecStart(i); }
function doneSec(i) { var s = job().secs[i]; ST.doneF[i] = 1; ST.prog[i] = 1; log(AGI[s.ag], "COMMIT", s.task + " 完成 · " + fmt(curModel().secCount[i]) + " 结点"); codeSecDone(i); }
function updateState(dt) {
  var k = PHASES[ST.ph], dur = phDur(k), n = job().secs.length, i;
  ST.t += dt;
  if (ST.t >= dur) {
    ST.t -= dur;
    if (k === "weave") for (i = 0; i < n; i++) { if (!ST.startF[i]) startSec(i); if (!ST.doneF[i]) doneSec(i); }
    ST.ph++;
    if (ST.ph >= PHASES.length) { nextJob(); return; }
    enterPhase();
    k = PHASES[ST.ph]; dur = phDur(k);
  }
  var p = ST.t / dur, act = 0;
  ST.verY = -9; ST.del = 0; ST.dis = 0;
  if (k === "dispatch") { ST.desc = ease(p * 1.3); ST.grow = 1; ST.cardsOn = Math.min(n, Math.floor(clamp(p * 1.3, 0, 1) * n + 0.0001)); for (i = 0; i < n; i++) ST.prog[i] = 0; }
  else if (k === "spin") { ST.desc = 1; ST.grow = 1; ST.cardsOn = n; }
  else if (k === "weave") {
    ST.desc = 1; ST.grow = 1; ST.cardsOn = n;
    for (i = 0; i < n; i++) {
      var q = clamp((ST.t - ST.start[i]) / ST.dur[i], 0, 1);
      if (q > 0 && !ST.startF[i]) startSec(i);
      if (!ST.doneF[i]) ST.prog[i] = q;
      if (q >= 1 && !ST.doneF[i]) doneSec(i);
      if (q > 0 && q < 1) act++;
    }
  }
  else if (k === "verify") { ST.grow = 1; ST.verY = -0.06 + 1.26 * ease(p); for (i = 0; i < n; i++) ST.prog[i] = 1; }
  else if (k === "deliver") { ST.grow = 1; ST.del = Math.sin(Math.PI * clamp(p, 0, 1)); }
  else if (k === "unravel") { ST.dis = easeIO(p); ST.grow = 1; ST.desc = 1 - 0.55 * ease(p); ST.cardsOn = Math.round(n * (1 - ease(p))); }
  ST.tension += ((k === "weave" ? 0.5 + act * 0.18 : k === "spin" ? 0.6 : 0.3) - ST.tension) * Math.min(1, dt * 2);
  if (ST.pulse >= 0) { ST.pulse += dt / 1.8; if (ST.pulse >= 1) ST.pulse = -1; }
  if (ST.focus >= 0) { ST.focusT -= dt; if (ST.focusT <= 0) ST.focus = -1; }
}
/* 每台织机当前在干什么：act 0~1 决定部件转速、发光强度、丝光亮度 */
function spiderState(a) {
  var k = PHASES[ST.ph], j = job(), si = secOfAgent(a), chk = AGI[j.check] === a;
  if (k === "dispatch") return si >= 0 ? { act: 0.45, st: "接令", en: "RECV", sec: si } : { act: 0.25, st: "待命", en: "IDLE", sec: -1 };
  if (k === "spin") return si >= 0 ? { act: 0.75, st: "吐丝", en: "SPIN", sec: si } : { act: 0.3, st: "待命", en: "IDLE", sec: -1 };
  if (k === "weave") {
    if (si < 0) return { act: chk ? 0.35 : 0.2, st: chk ? "巡检" : "待命", en: chk ? "PATROL" : "IDLE", sec: -1 };
    var p = ST.prog[si];
    if (p > 0 && p < 1) return { act: 1, st: "织网", en: "WEAVE", sec: si };
    if (p >= 1) return { act: 0.28, st: "完成", en: "DONE", sec: si };
    return { act: 0.4, st: "待织", en: "QUEUE", sec: si };
  }
  if (k === "verify") return chk ? { act: 1, st: "校验", en: "VERIFY", sec: -1 } : { act: 0.25, st: "完成", en: "DONE", sec: si };
  if (k === "deliver") return { act: 0.5, st: "交付", en: "DELIVER", sec: si };
  return { act: 0.2, st: "收网", en: "RESET", sec: si };
}

/* =====================================================================
   10. 2D：数据雨、总控刻度、牵引线、光丝、织机光梁、垂丝、机械光效、标签引线
   ===================================================================== */
var SPP = [], SPS = [];
var BOB = AGENTS.map(function (a, i) { return mulberry32(700 + i * 17)() * TAU; });
var MACT = 0.5, ZERO3 = [0, 0, 0];
function computeSpiders(t) {
  for (var i = 0; i < 8; i++) {
    var b = L.sp[i]; if (!b) continue;
    var s = spiderState(i); SPS[i] = s;
    var y = b.y - (1 - ST.desc) * 12 * L.bs + Math.sin(t * 0.9 + BOB[i]) * 4 * L.bs + (s.act > 0.9 ? Math.sin(t * 7 + i) * 1 * L.bs : 0);
    SPP[i] = { x: b.x + Math.sin(t * 0.37 + i * 2.1) * 2.5 * L.bs, y: y, sc: L.spS, act: s.act, ex: 0, ey: 0, tx: 0, ty: 0 };
  }
  var k = PHASES[ST.ph], pulse = ST.pulse >= 0 ? Math.sin(Math.PI * ST.pulse) : 0;
  MACT = k === "dispatch" || k === "deliver" ? 0.85 + 0.15 * pulse : 0.45 + 0.4 * pulse;
}
/* 机械的整体朝向与部件联动（子部件跟着父部件走：机械臂、云台）；活跃度越高转得越快 */
function updateMachines(dt, t) {
  var i;
  for (i = 0; i < MO.length; i++) {
    var o = MO[i], act = i === MASTER ? MACT : (SPP[i] ? SPP[i].act : 0.3), j;
    o.t += dt * (RM ? 0.3 : (0.45 + act * 1.3));
    o.view = mMul(mRotX(o.pitch), mRotY(o.yaw + o.spin * o.t + (i === MASTER ? Math.sin(t * 0.2) * 0.12 : Math.sin(t * 0.3 + i) * 0.06)));
    for (j = 0; j < o.parts.length; j++) {
      var pt = o.parts[j], Rl = I3, Tl = ZERO3;
      if (pt.ax) {
        var ang = pt.ao + pt.sp * o.t + (pt.osc ? pt.osc * Math.sin(t * pt.of * (RM ? 0.3 : 1) + i * 1.7 + pt.ph) : pt.ph);
        Rl = rotAxis(pt.ax, ang); var rp = mApply(Rl, pt.pv); Tl = [pt.pv[0] - rp[0], pt.pv[1] - rp[1], pt.pv[2] - rp[2]];
      }
      if (pt.pa >= 0) { var PP = o.parts[pt.pa], tt = mApply(PP.R, Tl); pt.R = mMul(PP.R, Rl); pt.T = [tt[0] + PP.T[0], tt[1] + PP.T[1], tt[2] + PP.T[2]]; }
      else { pt.R = Rl; pt.T = Tl; }
    }
  }
  for (i = 0; i < 8; i++) { var sp = SPP[i]; if (!sp) continue; var e = projObj(i, MO[i].emit, MO[i].ep), tp = projObj(i, MO[i].top, 0); sp.ex = e[0]; sp.ey = e[1]; sp.tx = tp[0]; sp.ty = tp[1]; }
}
function projObj(i, p, pi) {
  var o = MO[i], pos = i === MASTER ? L.core : SPP[i], sc = (i === MASTER ? L.core.S : L.uS) * o.s;
  if (pi) { var pt = o.parts[pi]; if (pt) { var q = mApply(pt.R, p); p = [q[0] + pt.T[0], q[1] + pt.T[1], q[2] + pt.T[2]]; } }
  var pv = mApply(o.view || I3, p), k = CAM / Math.max(CAM - pv[2], 0.25);
  return [pos.x + pv[0] * sc * k, pos.y - pv[1] * sc * k];
}

/* 喷射光丝：每台织机向自己负责的织位喷 7 束，再向别的织位甩几束，校验机连向所有织位（GPU 光带） */
var STR = [], STRN = 34, SGEO = null, SIDX = 0;
var SPAL = [[1, 0.88, 0.8], [1, 0.56, 0.72], [1, 0.78, 0.46], [1, 0.5, 0.48], [1, 0.95, 0.9], [0.86, 0.7, 1]];
function mkStrand(a, c, own, rr, chk) {
  var base = hex3(AGENTS[a].c), pal = SPAL[Math.floor(rr() * SPAL.length)], mx = 0.3 + rr() * 0.35;
  return { a: a, c: c, own: own, chk: !!chk, dx: (rr() - 0.5) * 10, ex: own ? -0.12 + rr() * 1.24 : 0.1 + rr() * 0.8, sag: rr(), fan: rr(), bend: rr() - 0.5, lift: rr() * 18, sd: rr() < 0.5 ? -1 : 1, seed: rr(), d: rr() * 0.35,
    col: [base[0] + (pal[0] - base[0]) * mx, base[1] + (pal[1] - base[1]) * mx, base[2] + (pal[2] - base[2]) * mx] };
}
function buildStrands() {
  STR = [];
  var j = job(), n = j.secs.length, rr = mulberry32(77 + ST.job * 31), i, k, a;
  for (i = 0; i < n; i++) { a = AGI[j.secs[i].ag]; for (k = 0; k < 9; k++) STR.push(mkStrand(a, i, true, rr)); }
  for (a = 0; a < 8; a++) for (k = 0; k < 5; k++) STR.push(mkStrand(a, Math.floor(rr() * n), false, rr));
  var ca = AGI[j.check]; for (i = 0; i < n; i++) STR.push(mkStrand(ca, i, false, rr, true));
  SGEO = new Float32Array(STR.length * STRN * 2 * 10);
  var idx = new Uint16Array(STR.length * (STRN - 1) * 6), q = 0;
  for (i = 0; i < STR.length; i++) for (k = 0; k < STRN - 1; k++) { var b = (i * STRN + k) * 2; idx[q++] = b; idx[q++] = b + 1; idx[q++] = b + 3; idx[q++] = b; idx[q++] = b + 3; idx[q++] = b + 2; }
  SIDX = q;
  if (gl) { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, B.strI); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW); }
}
/* 光丝强度：0~1 是平时一直亮着的光束；超过 1 的部分是「开工激光」（白热芯 + 闪烁 + 高速光团） */
function strandInt(s, k) {
  var base = s.own ? 0.5 : (s.chk ? 0.26 : 0.4);
  if (k === "spin") return s.own ? 1.65 : base;
  if (k === "weave") { var p = ST.prog[s.c], on = p > 0 && p < 1; if (s.own && on) return 2.0; return on ? 0.6 : base; }
  if (k === "verify") return s.chk ? 1.8 : base;
  if (k === "deliver") return s.own ? 0.85 : base;
  return base;
}
function splitBz(p, t) {
  var x01 = p[0] + (p[2] - p[0]) * t, y01 = p[1] + (p[3] - p[1]) * t, x12 = p[2] + (p[4] - p[2]) * t, y12 = p[3] + (p[5] - p[3]) * t, x23 = p[4] + (p[6] - p[4]) * t, y23 = p[5] + (p[7] - p[5]) * t;
  var xa = x01 + (x12 - x01) * t, ya = y01 + (y12 - y01) * t, xb = x12 + (x23 - x12) * t, yb = y12 + (y23 - y12) * t;
  return [p[0], p[1], x01, y01, xa, ya, xa + (xb - xa) * t, ya + (yb - ya) * t];
}
function fillStrandGeo() {
  var k = PHASES[ST.ph], bs = Math.max(0.5, L.bs), d = L.dpr, i, j, o = 0;
  for (i = 0; i < STR.length; i++) {
    var s = STR[i], g = clamp(ST.grow * 1.4 - s.d, 0, 1), it = strandInt(s, k), sp = SPP[s.a], cd = L.cards[s.c];
    var ok = g > 0.002 && it > 0.01 && sp && cd, cp = null;
    if (ok) {
      var x0 = sp.ex + s.dx * sp.sc * 0.2, y0 = sp.ey + 1, x3 = cd.x + cd.w * s.ex, y3 = L.beamY - s.lift * L.bs, dy = y3 - y0, dx = x3 - x0, ad = Math.abs(dx), sg = ad > 40 * L.bs ? (dx >= 0 ? 1 : -1) : s.sd;
      /* 出射角各不相同（扇形散开），落到卡片上方前先水平掠过一段，像视频里那样一层层搭在织位上 */
      cp = [x0, y0, x0 + dx * (0.1 + 0.5 * s.fan) + s.bend * 190 * L.bs, y0 + dy * (0.25 + s.sag * 0.6), x3 - sg * (ad * (0.3 + s.sag * 0.35) + (30 + 50 * s.fan) * L.bs), y3 + (1 + s.lift * 0.4) * L.bs, x3, y3];
      if (g < 1) cp = splitBz(cp, g);
    }
    var hw = (4.2 + 1.6 * Math.min(it, 1) + 3.4 * Math.max(it - 1, 0)) * bs * d, len = 0, px = 0, py = 0;
    for (j = 0; j < STRN; j++) {
      var t = j / (STRN - 1), X = 0, Y = 0, tx = 1, ty = 0;
      if (ok) {
        var u = 1 - t;
        X = u * u * u * cp[0] + 3 * u * u * t * cp[2] + 3 * u * t * t * cp[4] + t * t * t * cp[6];
        Y = u * u * u * cp[1] + 3 * u * u * t * cp[3] + 3 * u * t * t * cp[5] + t * t * t * cp[7];
        tx = 3 * u * u * (cp[2] - cp[0]) + 6 * u * t * (cp[4] - cp[2]) + 3 * t * t * (cp[6] - cp[4]);
        ty = 3 * u * u * (cp[3] - cp[1]) + 6 * u * t * (cp[5] - cp[3]) + 3 * t * t * (cp[7] - cp[5]);
      }
      if (j > 0) len += Math.sqrt((X - px) * (X - px) + (Y - py) * (Y - py));
      px = X; py = Y;
      var tl = Math.sqrt(tx * tx + ty * ty) || 1, nx = -ty / tl, ny = tx / tl, w = hw * (0.6 + 0.4 * Math.min(1, t * 5)) * (1 - 0.2 * t);
      for (var side = -1; side <= 1; side += 2) {
        SGEO[o++] = X * d + nx * w * side; SGEO[o++] = Y * d + ny * w * side;
        SGEO[o++] = t; SGEO[o++] = side; SGEO[o++] = len / bs; SGEO[o++] = s.seed;
        SGEO[o++] = s.col[0]; SGEO[o++] = s.col[1]; SGEO[o++] = s.col[2]; SGEO[o++] = ok ? it : 0;
      }
    }
  }
}
function drawStrandsGL(t) {
  if (!SGEO || !STR.length) return;
  fillStrandGeo();
  var P = P_STRAND;
  gl.useProgram(P);
  gl.bindBuffer(gl.ARRAY_BUFFER, B.str); gl.bufferData(gl.ARRAY_BUFFER, SGEO, gl.DYNAMIC_DRAW);
  attr(P, "aXY", B.str, 2, 40, 0); attr(P, "aS", B.str, 4, 40, 8); attr(P, "aC", B.str, 4, 40, 24);
  gl.uniform2f(U(P, "uRes"), glc.width, glc.height); gl.uniform1f(U(P, "uTime"), RM ? 0 : now);
  gl.blendFunc(gl.ONE, gl.ONE);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, B.strI); gl.drawElements(gl.TRIANGLES, SIDX, gl.UNSIGNED_SHORT, 0);
  unbindAll();
}

/* 织机光梁：所有光丝汇到这里，正在织的织位上方更亮 */
function drawBeam(c, t) {
  if (!L.cards.length) return;
  var x0 = L.beamX0, x1 = L.beamX1, y = L.beamY, bs = Math.max(0.5, L.bs), lv = 0.25 + 0.75 * ST.grow, i, j = job();
  var g = c.createLinearGradient(x0, 0, x1, 0);
  g.addColorStop(0, "rgba(200,225,255,0)"); g.addColorStop(0.12, "rgba(225,238,255," + (0.6 * lv) + ")"); g.addColorStop(0.88, "rgba(255,225,200," + (0.6 * lv) + ")"); g.addColorStop(1, "rgba(255,210,180,0)");
  c.fillStyle = g; c.fillRect(x0, y - 1 * bs, x1 - x0, 2 * bs);
  var g2 = c.createLinearGradient(0, y - 14 * bs, 0, y + 10 * bs);
  g2.addColorStop(0, "rgba(160,200,255,0)"); g2.addColorStop(0.6, "rgba(190,215,255," + (0.14 * lv) + ")"); g2.addColorStop(1, "rgba(160,200,255,0)");
  c.fillStyle = g2; c.fillRect(x0, y - 14 * bs, x1 - x0, 24 * bs);
  for (i = 0; i < L.cards.length && i < j.secs.length; i++) {
    var p = ST.prog[i], on = PHASES[ST.ph] === "weave" && p > 0 && p < 1, chk = PHASES[ST.ph] === "verify";
    if (!on && !chk && PHASES[ST.ph] !== "spin") continue;
    var cd = L.cards[i], cx = cd.x + cd.w / 2, a = AGI[j.secs[i].ag], rr = (on ? 80 : 50) * bs * (1 + 0.08 * Math.sin(t * 6 + i));
    var g3 = c.createRadialGradient(0, 0, 0, 0, 0, rr);
    g3.addColorStop(0, "rgba(255,252,245," + (on ? 0.55 : 0.25) + ")"); g3.addColorStop(0.25, rgbA(TINT[a], on ? 0.45 : 0.2)); g3.addColorStop(1, rgbA(TINT[a], 0));
    c.save(); c.translate(cx, y); c.scale(1, 0.26); c.fillStyle = g3; c.beginPath(); c.arc(0, 0, rr, 0, TAU); c.fill(); c.restore();
  }
}

/* 一滴一滴：每个织位卡底部不断滴下发光的液滴，落到下方织造台正在织的位置，溅起光圈，项目就这样一点点被「滴」出来 */
var HEADS = [], HSM = [], DROPS = [], SPL = [], dropAcc = [];
function frontPoint(i) { var m = curModel(), hi = m.secStart[i] + Math.min(m.secCount[i] - 1, Math.floor(clamp(ST.prog[i], 0, 1) * m.secCount[i])); return [m.pos[hi * 3], m.pos[hi * 3 + 1], m.pos[hi * 3 + 2]]; }
function randPoint(i) { var m = curModel(), hi = m.secStart[i] + Math.floor(Math.random() * m.secCount[i]); return [m.pos[hi * 3], m.pos[hi * 3 + 1], m.pos[hi * 3 + 2]]; }
function stepDrops(dt) {
  var k = PHASES[ST.ph], j = job(), i;
  HEADS = [];
  for (i = 0; i < j.secs.length; i++) {
    var p = ST.prog[i], on = k === "weave" && p > 0 && p < 1;
    var rate = on ? 7 : (k === "weave" ? (p >= 1 ? 1.0 : 0.6) : k === "spin" ? 1.2 : k === "verify" ? 1.4 : k === "deliver" ? 0.8 : 0);
    if (k === "dispatch" && i < ST.cardsOn) rate = 0.4;
    if (dropAcc[i] === undefined) dropAcc[i] = Math.random();
    dropAcc[i] += dt * rate;
    while (dropAcc[i] >= 1) {
      dropAcc[i] -= 1;
      if (DROPS.length < 180) DROPS.push({ i: i, jx: Math.random() - 0.5, t: 0, dur: 0.48 + Math.random() * 0.22, on: on, tg: on ? null : (p >= 1 ? randPoint(i) : curModel().anchors[i]) });
    }
    var wgt = on ? 1.2 + 0.15 * Math.sin(now * 9 + i) : (p >= 1 ? 0.8 : 0.5);
    if (k === "unravel") wgt *= 1 - ST.dis;
    if (k === "verify") wgt = 0.75;
    if (k === "deliver") wgt = 0.9;
    /* 粒子云平时停在自己织位正下方的薄板后排（像视频里一排彩色星云），开织时飞到织造前沿，织完再回去 */
    var pad = [-2.0 + 4.0 * (i + 0.5) / j.secs.length, 0, -0.78 + 0.12 * Math.sin(i * 2.1)], tgp = on ? frontPoint(i) : pad, hs = HSM[i];
    if (!hs || hs.job !== ST.job) hs = HSM[i] = { x: tgp[0], z: tgp[2], job: ST.job };
    var kk = Math.min(1, dt * 3.2); hs.x += (tgp[0] - hs.x) * kk; hs.z += (tgp[2] - hs.z) * kk;
    HEADS[i] = { p: [hs.x, 0, hs.z], w: wgt, c: hex3(AGENTS[AGI[j.secs[i].ag]].c) };
  }
}
function drawDrops(c, dt) {
  var j = job(), bs = Math.max(0.5, L.bs), ph = PHASES[ST.ph], i, k;
  for (i = 0; i < j.secs.length; i++) {
    var cd = L.cards[i]; if (!cd) continue;
    if (ph === "dispatch" && i >= ST.cardsOn) continue;
    var a = AGI[j.secs[i].ag], p = ST.prog[i], tg = (ph === "weave" && p > 0 && p < 1) ? frontPoint(i) : curModel().anchors[i], sp = projStage(tg);
    var x0 = cd.x + cd.w / 2, y0 = cd.y + cd.h + 1;
    var g = c.createLinearGradient(x0, y0, sp[0], sp[1]); g.addColorStop(0, hexA(AGENTS[a].c, 0.42)); g.addColorStop(1, hexA(AGENTS[a].c, 0.06));
    c.strokeStyle = g; c.lineWidth = 0.9 * bs; c.beginPath(); c.moveTo(x0, y0 + 9 * bs); c.lineTo(sp[0], sp[1]); c.stroke();
    var gd0 = c.createRadialGradient(x0, y0 + 9 * bs, 0, x0, y0 + 9 * bs, 9 * bs); gd0.addColorStop(0, "rgba(255,252,245,0.95)"); gd0.addColorStop(0.3, rgbA(TINT[a], 0.55)); gd0.addColorStop(1, hexA(AGENTS[a].c, 0));
    c.fillStyle = gd0; c.beginPath(); c.arc(x0, y0 + 9 * bs, 9 * bs, 0, TAU); c.fill();
    if (!L.narrow) {
      var an = Math.atan2(sp[1] - y0, sp[0] - x0);
      c.save(); c.translate(x0, y0 + 9 * bs); c.rotate(an); c.globalCompositeOperation = "source-over";
      c.font = "500 " + Math.round(7.5 * bs) + "px JetBrains Mono, ui-monospace, monospace"; c.fillStyle = hexA(AGENTS[a].c, 0.75);
      c.fillText(j.secs[i].en, 14 * bs, -4 * bs); c.restore();
    }
  }
  for (k = DROPS.length - 1; k >= 0; k--) {
    var d = DROPS[k], cd2 = L.cards[d.i]; if (!cd2 || d.i >= j.secs.length) { DROPS.splice(k, 1); continue; }
    d.t += dt / d.dur;
    var ag = AGI[j.secs[d.i].ag], e = projStage(d.on ? frontPoint(d.i) : d.tg);
    var X0 = cd2.x + cd2.w * (0.5 + d.jx * 0.04), Y0 = cd2.y + cd2.h + 9 * bs;
    if (d.t >= 1) { DROPS.splice(k, 1); if (SPL.length < 140) SPL.push({ x: e[0], y: e[1], t: 0, a: ag, big: d.on }); continue; }
    var tt = d.t, yy = Y0 + (e[1] - Y0) * tt * tt, xx = X0 + (e[0] - X0) * (tt * tt * (3 - 2 * tt));
    var t2 = Math.max(0, tt - 0.1), y2 = Y0 + (e[1] - Y0) * t2 * t2, x2 = X0 + (e[0] - X0) * (t2 * t2 * (3 - 2 * t2));
    var gd = c.createLinearGradient(x2, y2, xx, yy); gd.addColorStop(0, hexA(AGENTS[ag].c, 0)); gd.addColorStop(1, rgbA(TINT[ag], 0.9));
    c.strokeStyle = gd; c.lineWidth = 1.8 * bs; c.beginPath(); c.moveTo(x2, y2); c.lineTo(xx, yy); c.stroke();
    var r = (d.on ? 5.5 : 4) * bs, gh = c.createRadialGradient(xx, yy, 0, xx, yy, r);
    gh.addColorStop(0, "rgba(255,252,245,0.95)"); gh.addColorStop(0.3, rgbA(TINT[ag], 0.6)); gh.addColorStop(1, hexA(AGENTS[ag].c, 0));
    c.fillStyle = gh; c.beginPath(); c.arc(xx, yy, r, 0, TAU); c.fill();
  }
  for (k = SPL.length - 1; k >= 0; k--) {
    var s = SPL[k]; s.t += dt / (s.big ? 0.55 : 0.45);
    if (s.t >= 1) { SPL.splice(k, 1); continue; }
    var rr = (3 + (s.big ? 17 : 10) * s.t) * bs, al = 1 - s.t;
    c.strokeStyle = rgbA(TINT[s.a], 0.85 * al); c.lineWidth = 1.2 * bs;
    c.beginPath(); c.ellipse(s.x, s.y, rr, rr * 0.36, 0, 0, TAU); c.stroke();
    if (s.t < 0.3) { var gs2 = c.createRadialGradient(s.x, s.y, 0, s.x, s.y, 13 * bs); gs2.addColorStop(0, "rgba(255,250,240," + (0.9 * (1 - s.t / 0.3)) + ")"); gs2.addColorStop(1, hexA(AGENTS[s.a].c, 0)); c.fillStyle = gs2; c.beginPath(); c.arc(s.x, s.y, 13 * bs, 0, TAU); c.fill(); }
  }
}
/* 薄板中央的小字（参考视频里的 STATE 标注） */
function drawStateLabel(c) {
  if (L.narrow) return;
  var p = projStage([0, 0, 0.32]), bs = Math.max(0.5, L.bs);
  c.font = "500 " + Math.round(8.5 * bs) + "px JetBrains Mono, ui-monospace, monospace"; c.textAlign = "center";
  c.fillStyle = "rgba(225,232,245,0.6)"; c.fillText("STATE  ·  ONE SHARED BUILD", p[0], p[1]);
  c.fillStyle = "rgba(160,172,190,0.45)"; c.fillText(job().id + " · " + job().kindName, p[0], p[1] + 12 * bs);
  c.textAlign = "left";
}
/* 织造台下沿的彩色漏光（参考视频里石板底部的紫 / 绿 / 粉色光） */
var SLAB_GLOW = [[-1.85, "#9a5cff", 0.3], [-0.65, "#d070ff", 0.12], [0.65, "#40d8c0", 0.12], [1.85, "#3fe08a", 0.3]];
function drawSlabGlow(c, t) {
  var bs = Math.max(0.5, L.bs), i;
  for (i = 0; i < SLAB_GLOW.length; i++) {
    var q = SLAB_GLOW[i], p = projStage([q[0], 0, 1.28]), r = 190 * bs * (0.92 + 0.08 * Math.sin(t * 0.7 + i));
    var g = c.createRadialGradient(0, 0, 0, 0, 0, r);
    g.addColorStop(0, hexA(q[1], q[2] + 0.08 * ST.del)); g.addColorStop(1, hexA(q[1], 0));
    c.save(); c.translate(p[0], p[1] + 4 * bs); c.scale(1, 0.32); c.fillStyle = g; c.beginPath(); c.arc(0, 0, r, 0, TAU); c.fill(); c.restore();
  }
  /* 每个落点上方的彩色光雾（粒子云本体在 GPU 里画） */
  for (i = 0; i < HEADS.length; i++) {
    var h = HEADS[i]; if (!h || h.w < 0.02) continue;
    var w = Math.min(h.w, 1.3), pp = projStage([h.p[0], 0, h.p[2]]), rr = (70 + 60 * w) * bs, col = "rgba(" + Math.round(h.c[0] * 255) + "," + Math.round(h.c[1] * 255) + "," + Math.round(h.c[2] * 255) + ",";
    var g2 = c.createRadialGradient(0, 0, 0, 0, 0, rr);
    g2.addColorStop(0, "rgba(255,250,240," + (0.16 * w) + ")"); g2.addColorStop(0.2, col + (0.2 * w) + ")"); g2.addColorStop(0.6, col + (0.06 * w) + ")"); g2.addColorStop(1, col + "0)");
    c.save(); c.translate(pp[0], pp[1]); c.scale(1, 0.5); c.fillStyle = g2; c.beginPath(); c.arc(0, 0, rr, 0, TAU); c.fill(); c.restore();
  }
}

/* 总控卫星底部的 8 个发射喇叭 → 各台织机的链路：下达任务时，指令光点往下送；交付时往回送 */
function drawDrag(c, t) {
  var k = PHASES[ST.ph], bs = Math.max(0.5, L.bs), i;
  var hot = k === "dispatch" ? 1 : (k === "deliver" ? 0.8 : 0.35);
  for (i = 0; i < 8; i++) {
    var sp = SPP[i]; if (!sp) continue;
    var p0 = projObj(MASTER, PORT_TIP[i], 0);
    var x0 = p0[0], y0 = p0[1], tx = sp.tx, ty = sp.ty;
    var qx = (x0 + tx) / 2, qy = (y0 + ty) / 2 + 16 * bs;
    c.setLineDash([]); c.lineWidth = 0.8 * bs; c.strokeStyle = "rgba(205,222,255,0.22)";
    c.beginPath(); c.moveTo(x0, y0); c.quadraticCurveTo(qx, qy, tx, ty); c.stroke();
    c.fillStyle = hexA(AGENTS[i].c, 0.85); c.fillRect(x0 - 1.5 * bs, y0 - 1.5 * bs, 3 * bs, 3 * bs);
    if (RM) continue;
    c.setLineDash([5 * bs, 60 * bs]);
    c.lineDashOffset = (k === "deliver" ? 1 : -1) * t * (k === "dispatch" ? 170 : 70) - i * 29;
    c.lineWidth = 1.8 * bs; c.strokeStyle = rgbA(TINT[i], 0.85 * hot);
    c.beginPath(); c.moveTo(x0, y0); c.quadraticCurveTo(qx, qy, tx, ty); c.stroke();
    c.setLineDash([]);
  }
}

/* 总控机械外圈刻度 + 顶部数据雨 */
var RAIN = (function () { var rr = mulberry32(31), a = [], i; for (i = 0; i < 52; i++) a.push({ f: rr(), sp: 40 + rr() * 120, len: 30 + rr() * 140, ph: rr() * 2000, a: 0.08 + rr() * 0.22 }); return a; })();
function drawRain(c, t) {
  if (L.narrow) return;
  var bs = L.bs, x0 = L.core.x - 470 * bs, w = 940 * bs, H = L.core.y + 150 * bs, i;
  for (i = 0; i < RAIN.length; i++) {
    var r = RAIN[i], x = x0 + r.f * w;
    var fade = 1 - Math.abs(r.f - 0.5) * 1.6;
    if (fade <= 0) continue;
    c.fillStyle = "rgba(150,185,235," + (0.035 * fade) + ")"; c.fillRect(x, 0, 1, H);
    if (RM) continue;
    var len = r.len * bs, y = ((t * r.sp * bs + r.ph) % (H + len)) - len;
    var g = c.createLinearGradient(0, y, 0, y + len);
    g.addColorStop(0, "rgba(170,205,255,0)"); g.addColorStop(1, "rgba(200,225,255," + (r.a * fade) + ")");
    c.fillStyle = g; c.fillRect(x, y, 1, len);
  }
}
function drawCoreHud(c, t) {
  var bs = Math.max(0.5, L.bs), cx = L.core.x, cy = L.core.y, r = L.core.S * 1.85, i, rot = RM ? 0 : t * 0.05;
  c.lineWidth = 1;
  for (i = 0; i < 96; i++) {
    var a = i / 96 * TAU + rot, l = (i % 8 === 0 ? 6 : 2.5) * bs;
    c.strokeStyle = i % 8 === 0 ? "rgba(170,200,240,0.24)" : "rgba(170,200,240,0.09)";
    c.beginPath(); c.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r * 0.92); c.lineTo(cx + Math.cos(a) * (r + l), cy + Math.sin(a) * (r + l) * 0.92); c.stroke();
  }
  c.strokeStyle = "rgba(156,208,255,0.32)";
  for (i = 0; i < 3; i++) { var a0 = -rot * 1.6 + i * TAU / 3; c.beginPath(); c.ellipse(cx, cy, r - 5 * bs, (r - 5 * bs) * 0.92, 0, a0, a0 + 0.36); c.stroke(); }
  if (ST.pulse >= 0) {
    var pr = r * (1 + ST.pulse * 1.4);
    c.strokeStyle = "rgba(200,225,255," + (0.5 * (1 - ST.pulse)) + ")"; c.lineWidth = 1.5 * bs;
    c.beginPath(); c.ellipse(cx, cy, pr, pr * 0.92, 0, 0, TAU); c.stroke();
  }
}

/* 交付：织好的项目化作一道光柱，回送给顶部的总控机械 */
function drawDeliverBeam(c, t) {
  if (ST.del <= 0.01) return;
  var m = curModel(), top = 0, i;
  for (i = 0; i < m.tops.length; i++) top = Math.max(top, m.tops[i]);
  var p0 = projStage([0, top, 0]), me = projObj(MASTER, MO[MASTER].emit), x = p0[0], y0 = p0[1], y1 = me[1], bs = Math.max(0.5, L.bs), w = (5 + 10 * ST.del) * bs;
  var g = c.createLinearGradient(x - w * 2, 0, x + w * 2, 0);
  g.addColorStop(0, "rgba(200,225,255,0)"); g.addColorStop(0.5, "rgba(235,242,255," + (0.3 * ST.del) + ")"); g.addColorStop(1, "rgba(200,225,255,0)");
  c.fillStyle = g; c.fillRect(x - w * 2, y1, w * 4, y0 - y1);
  c.fillStyle = "rgba(255,255,255," + (0.5 * ST.del) + ")"; c.fillRect(x - 0.6 * bs, y1, 1.2 * bs, y0 - y1);
  if (RM) return;
  for (i = 0; i < 26; i++) {
    var f = (t * (0.35 + (i % 5) * 0.08) + i * 0.173) % 1, yy = y0 + (y1 - y0) * f, xx = x + Math.sin(i * 7.1 + t * 3) * w * 1.6;
    c.fillStyle = "rgba(240,246,255," + (0.8 * ST.del * Math.sin(f * Math.PI)) + ")"; c.fillRect(xx - 1, yy - 1, 2, 2);
  }
}

/* 机械的 2D 光效：喷口辉光与喷溅火花、活跃时的锁定框；总控喷口的辉光 */
function drawUnitFx(c, i, t) {
  var sp = SPP[i]; if (!sp) return;
  var bs = Math.max(0.5, L.bs), act = sp.act, tc = TINT[i], col = AGENTS[i].c;
  var gr = (7 + 12 * act) * bs * (1 + 0.12 * Math.sin(t * 9 + i));
  var g = c.createRadialGradient(sp.ex, sp.ey, 0, sp.ex, sp.ey, gr);
  g.addColorStop(0, rgbA(tc, 0.55 + 0.35 * act)); g.addColorStop(0.4, hexA(col, 0.22 * (0.5 + act))); g.addColorStop(1, hexA(col, 0));
  c.fillStyle = g; c.beginPath(); c.arc(sp.ex, sp.ey, gr, 0, TAU); c.fill();
  var hr = L.uS * 0.95 * MO[i].s, k;
  if (!RM) for (k = 0; k < (act >= 0.9 ? 14 : 6); k++) {
    var f = (t * (1.4 + act * 2.4) + k / 14 + i * 0.13) % 1, an = Math.PI / 2 + (((k * 7) % 9) / 8 - 0.5) * 0.9, dd = f * (14 + 26 * act) * bs;
    c.fillStyle = rgbA(tc, (1 - f) * (0.4 + 0.6 * act)); c.fillRect(sp.ex + Math.cos(an) * dd - 1, sp.ey + Math.sin(an) * dd - 1, 2, 2);
  }
  if (act >= 0.9 && !L.narrow) {
    var bx = hr * 1.05, by = hr * 1.12, l = 7 * bs, x = sp.x, y = sp.y + 4 * bs;
    c.strokeStyle = hexA(col, 0.75); c.lineWidth = 1;
    [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (q) { var px = x + q[0] * bx, py = y + q[1] * by; c.beginPath(); c.moveTo(px, py - q[1] * l); c.lineTo(px, py); c.lineTo(px - q[0] * l, py); c.stroke(); });
  }
}
function drawMasterFx(c, t) {
  var bs = Math.max(0.5, L.bs), pulse = ST.pulse >= 0 ? Math.sin(Math.PI * ST.pulse) : 0;
  for (var i = 0; i < 8; i++) {
    var q = projObj(MASTER, PORT_TIP[i], 0), qr = (5 + 7 * MACT) * bs;
    var gq = c.createRadialGradient(q[0], q[1], 0, q[0], q[1], qr);
    gq.addColorStop(0, rgbA(TINT[i], 0.7 * (0.4 + 0.6 * MACT))); gq.addColorStop(1, hexA(AGENTS[i].c, 0));
    c.fillStyle = gq; c.beginPath(); c.arc(q[0], q[1], qr, 0, TAU); c.fill();
  }
  var e = projObj(MASTER, MO[MASTER].emit, 0), er = 14 * bs * (1 + 0.5 * MACT + 0.4 * pulse);
  var g2 = c.createRadialGradient(e[0], e[1], 0, e[0], e[1], er);
  g2.addColorStop(0, "rgba(230,242,255,0.8)"); g2.addColorStop(1, "rgba(150,200,255,0)");
  c.fillStyle = g2; c.beginPath(); c.arc(e[0], e[1], er, 0, TAU); c.fill();
}
function drawLeaders(c) {
  if (!L.labs) return;
  var bs = Math.max(0.5, L.bs), i;
  for (i = 0; i < 8; i++) {
    var r = L.slab[i], sp = SPP[i]; if (!r || !sp) continue;
    var left = SLAB[i].side === "l", act = sp.act;
    var lx = left ? r.x + r.w : r.x, ly = r.y + r.h / 2, ex = sp.x + (left ? -1 : 1) * L.uS * 0.55, ey = sp.y;
    c.strokeStyle = hexA(AGENTS[i].c, 0.18 + act * 0.42); c.lineWidth = 1;
    c.beginPath(); c.moveTo(lx, ly); c.lineTo(lx + (left ? 14 : -14) * bs, ly); c.lineTo(ex, ey); c.stroke();
    c.fillStyle = hexA(AGENTS[i].c, 0.5 + act * 0.5); c.fillRect(ex - 1.5, ey - 1.5, 3, 3);
  }
}

/* =====================================================================
   11. DOM 刷新（低频）
   ===================================================================== */
var uiAcc = 0, beatAcc = 0, fpsAcc = 0, fpsN = 0, fpsVal = 60, histAcc = 0;
var EYE = { dispatch: "下达任务 · DISPATCH", spin: "机组吐丝 · SPINNING", weave: "正在织网 · NOW WEAVING", verify: "全网校验 · VERIFYING", deliver: "交付卫星 · DELIVERING", unravel: "收网 · RELEASING" };
var CAP = { dispatch: "DISPATCHING", spin: "SPINNING", weave: "WEAVING", verify: "VERIFYING", deliver: "RECEIVING", unravel: "LISTENING" };
var CST = { dispatch: "下令中", spin: "吐丝中", weave: "织网中", verify: "校验中", deliver: "接收交付", unravel: "待命" };
/* 真实事件阶段：下达→0、吐丝→1、织网→2、校验→3；没有真实事件时才用组件自带过场 */
function liveStep() {
  var ms = 0, any = false, i, secs = liveJob().secs;
  for (i = 0; i < secs.length; i++) { if (secs[i] && secs[i].ok !== null && secs[i].ok !== undefined) { any = true; ms = Math.max(ms, Number(secs[i].ms) || 0); } }
  if (!ST.evv || !any) return null;
  return ms >= 30000 ? 2 : ms >= 5000 ? 1 : 0;
}
function stepIndex(k) { var ls = liveStep(); return ls === null ? (k === "dispatch" ? 0 : k === "spin" ? 1 : k === "weave" ? 2 : k === "verify" ? 3 : 4) : ls; }
function stepProgress(k) {
  var n = job().secs.length, i, doneN = 0;
  /* 织网/校验按真实织片完成数，交付按「先织后交」，否则进度条与 0/N 自相矛盾 */
  if (k === "weave" || k === "verify") { for (i = 0; i < n; i++) if (ST.prog[i] >= 1) doneN++; return n ? doneN / n : 0; }
  if (k === "deliver") { var ls2 = liveStep(); if (ls2 !== null) return ls2 >= 3 ? 1 : 0.75 + 0.25 * (PD.deliver + ST.t) / (PD.deliver + PD.unravel); return clamp((PD.deliver + ST.t) / (PD.deliver + PD.unravel), 0, 1); }
  if (k === "unravel") return 1;
  return ST.t / phDur(k);
}
/* 实时分支的织位卡：只用真实进度/结果，避免再走下面按组件节奏的分支 */
function syncCardDom(n, k, si) {
  var secs = liveJob().secs || [];
  for (var i = 0; i < cardEls.length; i++) {
    var ce = cardEls[i], se = secEls[i], p = ST.prog[i], sc = secs[i];
    var on = !!sc && p > 0 && p < 1, dn = !!sc && (p >= 1 || sc.ok === false);
    var cls = (!sc ? "idle" : on ? "on" : dn ? "done" : "");
    setCls(ce, cls, "lc");
    var pc = dn ? 100 : Math.round(p * 100);
    if (sc) {
      var tEl = ce.el.querySelector(".lc-t"), hEl = ce.el.querySelector(".lc-h span");
      if (tEl) setTxt(tEl, gwText(sc.task, "实时请求"));
      if (hEl) setTxt(hEl, pad(i + 1, 2) + " · " + gwText(sc.en, "FLOW"));
      var nb = se.el.querySelector(".n b"), ne = se.el.querySelector(".n span em");
      if (nb) setTxt(nb, gwText(sc.n, "请求") + " · " + gwText(sc.task, "实时请求"));
      var ag = AGENTS[AGI[sc.ag]] || AGENTS[i];
      if (ne && ag) setTxt(ne, "U" + pad((AGI[sc.ag] >= 0 ? AGI[sc.ag] : i) + 1, 2) + " " + ag.id);
    }
    setTxt(ce.p, !sc ? "0%" : dn ? (sc.ok === false ? "FAIL" : "✓ OK") : pc + "%");
    ce.bar.style.width = pc + "%";
    setCls(se, (on ? "on" : dn ? "done" : "") + (ST.focus === i ? " focus" : ""), "sr");
    setTxt(se.p, !sc ? "0%" : dn ? (sc.ok === false ? "FAIL" : "✓ OK") : Math.round(p * 100) + "%");
    se.bar.style.width = Math.round(p * 100) + "%";
  }
}
function setCls(o, cls, base) { if (o.cls !== cls) { o.cls = cls; o.el.className = base + (cls ? " " + cls : ""); } }
function setTxt(el, s) { if (el.textContent !== s) el.textContent = s; }
function updateUI(dt) {
  var k = PHASES[ST.ph], j = job(), m = curModel(), n = j.secs.length, si = stepIndex(k), i;
  var ld = ST.evv ? liveJob() : j;
  /* 有真实事件后组件按真实数据定格：05 DELIVER（交付计数），进度条跟今日成功率，织位显示真实请求的进度/结果 */
  if (ST.evv) {
    var lp = liveProgress(), nsec = ld.secs.length || 1, secs = lp.secs, jq = 0;
    ST.ph = 4; ST.t = 0; ST.dis = 0; ST.desc = 1; ST.grow = 1; ST.cardsOn = n, k = PHASES[ST.ph], si = stepIndex(k);
    for (i = 0; i < n; i++) {
      var sc = ld.secs[i];
      var q0 = !sc ? 0 : sc.ok === false ? 0 : sc.ok ? 1 : clamp(0.15 + 0.7 * Math.min(1, (Number(sc.ms) || 0) / 30000), 0.15, 0.85);
      ST.prog[i] = q0; ST.startF[i] = sc ? 1 : 0; ST.doneF[i] = sc && (q0 >= 1 || sc.ok === false) ? 1 : 0;
      if (sc && (sc.ok === false || (q0 > 0 && q0 < 1))) jq++;
    }
    ST.del = clamp(lp.p, 0, 1);
    setTxt($("mSec"), (ld.secs || []).filter(function (x) { return x && x.ok; }).length + "/" + nsec);
    setTxt($("mKnot"), fmt(lp.knots));
    setTxt($("mSilk"), fmt(lp.knots * 0.41) + "<small>m</small>");
    setTxt($("pjId"), ld.id + " · " + gwText(ld.title, "实时流转"));
    setTxt($("pjT"), gwText(ld.title, "实时流转"));
    setTxt($("mEl"), ld.t0 ? fmt(ld.t0 / 1000) + "s" : "--");
    setTxt($("cQ"), String(jq));
    setTxt($("pjPct"), Math.round(lp.p * 100) + "%");
    $("pjBar").style.width = (clamp(lp.p, 0, 1) * 100).toFixed(1) + "%";
    $("cHb").innerHTML = (0.8 + 0.06 * Math.sin(now * 0.7) + Math.random() * 0.02).toFixed(2) + "<small>Hz</small>";
    $("cTen").innerHTML = (ST.tension * 1.8 + Math.random() * 0.04).toFixed(2) + "<small>kN</small>";
    /* 5 个阶段：按最新请求的耗时/结果定格（下达→吐丝→织网→校验），交付步跟今日交付比例 */
    var ls = liveStep(), stab = si;
    for (i = 0; i < 5; i++) {
      var li = stepEls[i]; if (!li) continue;
      li.className = i < stab ? "done" : i === stab ? "on" : "";
      li.querySelector("i").style.setProperty("--p", i < stab ? 1 : i === stab ? (ls === 0 ? 0.55 + 0.45 * (lp.p || 0) : 1) : 0);
    }
    setTxt($("coreCap"), CAP[k]);
    setTxt($("coreSt"), CST[k]);
    setTxt($("codeMeta"), ld.id + " · " + (EV_STAGES[ls || 0] || "deliver").toUpperCase());
    for (i = 0; i < 8; i++) {
      var g2 = SW[i], sl2 = SLAB[i], a2 = AGENTS[i];
      var sec2 = secOfLiveAgent(i);
      var sp = sec2 >= 0 && ld.secs[sec2] ? ld.secs[sec2] : null;
      var tagSt = sp ? (sp.ok === false ? "校验失败" : sp.ok ? "已交付" : "流转中") : "待命";
      var tagEn = sp ? (sp.ok === false ? "FAIL" : sp.ok ? "DONE" : "FLOW") : "IDLE";
      var task2 = sp ? sp.task : "等待真实请求";
      g2.rate += ((sp ? 1.6 : 0.3) - g2.rate) * Math.min(1, dt * 4);
      setCls(g2, sp && !sp.ok ? "done" : sp ? "on" : "", "sw");
      setTxt(g2.t, task2);
      setTxt(g2.tag, tagSt + " " + tagEn);
      g2.bar.style.width = clamp(g2.rate / 6, 0.02, 1) * 100 + "%";
      setTxt(g2.v, g2.rate.toFixed(1));
      setCls(sl2, sp ? "on" : "", "slab " + sl2.side);
      setTxt(sl2.t, sp ? sp.n + " · " + tagSt : "待命 · " + a2.role);
      setTxt(sl2.k, tagEn + " · " + g2.rate.toFixed(1) + " m/s");
    }
    setTxt($("swMeta"), (ld.secs.length || 0) + " ACTIVE · 8 ONLINE");
    setTxt($("sSilk"), fmt(TEL.silk)); setTxt($("sKnot"), fmt(TEL.knots));
    setTxt($("sbDel"), fmt(TEL.deliv)); setTxt($("sbSilk"), fmt(TEL.silk)); setTxt($("sbKnot"), fmt(TEL.knots));
    setTxt($("clock"), hms());
    setTxt($("mCap"), CAP[k] + " · " + gwText(ld.title, "实时流转"));
    setTxt($("mJob"), ld.id);
    setTxt($("mProg"), (ld.secs || []).filter(function (x) { return x && x.ok; }).length + " / " + nsec);
    setTxt($("mDel"), fmt(TEL.deliv));
    setTxt($("sbJob"), ld.id);
    setTxt($("delivMeta"), fmt(TEL.deliv) + " 笔成功");
    syncCardDom(n, k, si);
    renderHeat();
    return;
  }
  stepEls.forEach(function (li, idx) {
    var cls = idx < si ? "done" : idx === si ? "on" + (idx === 2 ? " hot" : "") : "";
    if (li.className !== cls) li.className = cls;
    li.querySelector("i").style.setProperty("--p", idx < si ? 1 : idx === si ? clamp(stepProgress(k), 0, 1).toFixed(3) : 0);
  });
  setTxt($("coreCap"), CAP[k]);
  setTxt($("coreSt"), CST[k]);
  setTxt($("codeMeta"), j.id + " · " + k.toUpperCase());
  var doneN = 0, knots = 0, startedN = 0;
  for (i = 0; i < n; i++) { if (ST.prog[i] >= 1) doneN++; if (ST.prog[i] > 0) startedN++; knots += ST.prog[i] * m.secCount[i]; }
  if (k === "unravel") { doneN = n; knots = m.n; }
  /* 真实数据在函数开头的 ST.evv 分支已处理并 return；这里只剩演示排程 */
  var jp = k === "unravel" ? 1 : clamp(stepProgress(k), 0, 1);
  setTxt($("mKnot"), fmt(knots));
  setTxt($("mSec"), doneN + "/" + n);
  setTxt($("mEl"), mmss((now - ST.jobT0) * 5));
  setTxt($("cQ"), String(k === "dispatch" ? n - ST.cardsOn + 3 : k === "weave" ? n - startedN : 0));
  setTxt($("mSilk"), fmt(knots * 0.41) + "<small>m</small>");
  setTxt($("pjPct"), Math.round(jp * 100) + "%");
  $("pjBar").style.width = (clamp(jp, 0, 1) * 100).toFixed(1) + "%";
  $("cHb").innerHTML = (0.8 + 0.06 * Math.sin(now * 0.7) + Math.random() * 0.02).toFixed(2) + "<small>Hz</small>";
  $("cTen").innerHTML = (ST.tension * 1.8 + Math.random() * 0.04).toFixed(2) + "<small>kN</small>";
  var phLive = ST.evv >= 4 && ST.evv < 6;
  for (i = 0; i < cardEls.length; i++) {
    var ce = cardEls[i], se = secEls[i], p = ST.prog[i], on = (phLive || k === "weave") && p > 0 && p < 1, dn = p >= 1 || k === "unravel";
    var vis = k !== "dispatch" || i < ST.cardsOn;
    var cls = (!vis ? "idle" : on ? "on" : dn ? "done" : "") + (ST.focus === i ? " focus" : "");
    setCls(ce, cls, "lc");
    var pc = dn ? 100 : Math.round(p * 100);
    setTxt(ce.p, (k === "verify" && dn) ? "✓ OK" : pc + "%");
    ce.bar.style.width = pc + "%";
    setCls(se, (on ? "on" : dn ? "done" : "") + (ST.focus === i ? " focus" : ""), "sr");
    setTxt(se.p, pc + "%");
    se.bar.style.width = pc + "%";
  }
  for (i = 0; i < 8; i++) {
    var st = SPS[i] || spiderState(i), g = SW[i], sl = SLAB[i], a = AGENTS[i];
    var tgtRate = st.act * (3.2 + Math.random() * 1.8);
    g.rate += (tgtRate - g.rate) * Math.min(1, dt * 6) + (Math.random() - 0.5) * 0.35 * st.act;
    g.rate = Math.max(0.05, g.rate);
    var cls2 = st.act >= 0.9 ? "on" : (st.en === "DONE" ? "done" : "");
    setCls(g, cls2, "sw");
    var task = st.sec >= 0 && ld.secs[st.sec] ? ld.secs[st.sec].task : (st.en === "VERIFY" || st.en === "PATROL" ? "全网巡检 · " + j.title : g.lastBeat);
    setTxt(g.t, task);
    setTxt(g.tag, st.st + " " + st.en);
    g.bar.style.width = clamp(g.rate / 6, 0.02, 1) * 100 + "%";
    setTxt(g.v, g.rate.toFixed(1));
    setCls(sl, st.act >= 0.9 ? "on" : "", "slab " + sl.side);
    setTxt(sl.t, st.sec >= 0 && ld.secs[st.sec] ? ld.secs[st.sec].n + " · " + st.st : st.st + " · " + a.role);
    setTxt(sl.k, st.en + " · " + g.rate.toFixed(1) + " m/s");
  }
  var act = 0; for (i = 0; i < 8; i++) if (SPS[i] && SPS[i].act >= 0.9) act++;
  setTxt($("swMeta"), act + " WEAVING · 8 ONLINE");
  setTxt($("sSilk"), fmt(TEL.deliv)); setTxt($("sKnot"), fmt(TEL.silk));
  setTxt($("sbDel"), fmt(TEL.deliv)); setTxt($("sbSilk"), fmt(TEL.silk)); setTxt($("sbKnot"), fmt(TEL.knots));
  setTxt($("clock"), hms());
  renderHeat();
  setTxt($("mCap"), EYE[k] + " · " + j.title); setTxt($("mJob"), j.id); setTxt($("mProg"), doneN + " / " + n); setTxt($("mDel"), fmt(TEL.deliv));
}

/* 03 光丝活动：8 台织机 × 最近 30 秒（每格 2.5s）的喷射强度热力格，最右一列是 NOW（与神经星环同款） */
var HEATN = 12, HEAT_SLOT = 2.5, heatAcc = 0, heatCv = $("heat"), heatX = heatCv ? heatCv.getContext("2d") : null;
var HEAT = AGENTS.map(function () { var r = [], c; for (c = 0; c < HEATN; c++) r.push(Math.random() < 0.25 ? Math.random() * 0.12 : 0.3 + Math.random() * 0.7); return r; });
var heatCur = AGENTS.map(function () { return 0; });
function stepHeat(dt) {
  var i;
  for (i = 0; i < AGENTS.length; i++) { var st = SPS[i]; heatCur[i] += dt * (st ? (st.act >= 0.9 ? 1 : st.act * 0.75) : 0.2) * (0.7 + Math.random() * 0.6); }
  heatAcc += dt;
  if (heatAcc >= HEAT_SLOT) { for (i = 0; i < AGENTS.length; i++) { HEAT[i].push(clamp(heatCur[i] / HEAT_SLOT, 0, 1)); HEAT[i].shift(); heatCur[i] = 0; } heatAcc = 0; }
}
function heatCol(v) {
  if (v < 0.05) return "rgba(186,212,240,0.05)";
  var k = clamp(v, 0, 1);
  return "rgba(" + Math.round(30 + 136 * k) + "," + Math.round(70 + 171 * k) + "," + Math.round(100 + 155 * k) + "," + (0.22 + 0.68 * k).toFixed(2) + ")";
}
function renderHeat() {
  if (!heatX || L.narrow) return;
  var w = heatCv.clientWidth, h = heatCv.clientHeight; if (w < 4 || h < 4) return;
  var kx = clamp((window.devicePixelRatio || 1) * L.bs, 1, 3), bw = Math.round(w * kx), bh = Math.round(h * kx);
  if (heatCv.width !== bw || heatCv.height !== bh) { heatCv.width = bw; heatCv.height = bh; }
  var x = heatX, lw = 84, cols = HEATN + 1, cw = (w - lw - 2) / cols, rows = AGENTS.length, rh = (h - 18) / rows, r, c;
  x.setTransform(kx, 0, 0, kx, 0, 0); x.clearRect(0, 0, w, h);
  x.textBaseline = "middle"; x.textAlign = "left";
  for (r = 0; r < rows; r++) {
    var y = r * rh, st = SPS[r], on = st && st.act >= 0.9;
    x.font = "700 9.5px JetBrains Mono, ui-monospace, monospace";
    x.fillStyle = on ? AGENTS[r].c : hexA(AGENTS[r].c, 0.72);
    x.fillText(AGENTS[r].id.toUpperCase(), 0, y + rh / 2);
    for (c = 0; c < cols; c++) {
      var v = c < HEATN ? HEAT[r][c] : heatCur[r] / Math.max(0.35, heatAcc);
      x.fillStyle = heatCol(v);
      x.fillRect(lw + c * cw + 1, y + 1.5, cw - 3, rh - 3);
    }
  }
  x.strokeStyle = "rgba(166,241,255,0.8)"; x.lineWidth = 1;
  x.strokeRect(lw + HEATN * cw + 0.5, 0.5, cw - 2, rows * rh - 1);
  x.font = "500 8.5px JetBrains Mono, ui-monospace, monospace"; x.fillStyle = "#6b7685";
  x.fillText("-30s", lw, h - 7);
  x.fillText("强度 / 满载", lw + cw * 4.2, h - 7);
  x.textAlign = "right"; x.fillStyle = "#a6f1ff"; x.fillText("NOW", w - 2, h - 7); x.textAlign = "left";
}
function pushHist() {
  for (var i = 0; i < SW.length; i++) {
    var g = SW[i], st = SPS[i] || { act: 0.3 };
    g.hv.push(clamp(st.act * (0.3 + Math.random() * 0.8) + Math.random() * 0.12, 0.04, 1));
    if (g.hv.length > g.hist.length) g.hv.shift();
    var off = g.hist.length - g.hv.length;
    for (var b = 0; b < g.hist.length; b++) { var v = b >= off ? g.hv[b - off] : 0; g.hist[b].style.height = Math.max(6, Math.round(v * 100)) + "%"; }
  }
}
function heartbeat() {
  if (ST.evv) return;
  var i = Math.floor(Math.random() * AGENTS.length), a = AGENTS[i], b = a.beat[Math.floor(Math.random() * a.beat.length)];
  SW[i].lastBeat = b;
  log(i, ["SYNC", "FETCH", "KNOT", "CHECK", "EMBED"][Math.floor(Math.random() * 5)], b);
}

/* =====================================================================
   12. WebGL 绘制
   ===================================================================== */
var progArr = new Float32Array(8), colArr = new Float32Array(24), hpArr = new Float32Array(24), hcArr = new Float32Array(24);
function syncCols() {
  var j = job();
  for (var i = 0; i < 8; i++) { var col = i < j.secs.length ? hex3(AGENTS[AGI[j.secs[i].ag]].c) : [1, 1, 1]; colArr[i * 3] = col[0]; colArr[i * 3 + 1] = col[1]; colArr[i * 3 + 2] = col[2]; }
}
function drawGL(t) {
  var dpr = L.dpr, m = curModel(), i;
  gl.viewport(0, 0, glc.width, glc.height);
  gl.clearColor(0.016, 0.024, 0.039, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.disable(gl.DEPTH_TEST);
  gl.blendFunc(gl.ONE, gl.ONE);
  gl.useProgram(P_STAR);
  gl.uniform1f(U(P_STAR, "uTime"), t); gl.uniform1f(U(P_STAR, "uDpr"), dpr); gl.uniform1f(U(P_STAR, "uLine"), 0);
  attr(P_STAR, "aS", B.sv, 4); gl.drawArrays(gl.POINTS, 0, STAR_N); unbindAll();

  for (i = 0; i < 8; i++) {
    progArr[i] = ST.prog[i] || 0;
    var h = HEADS[i];
    hpArr[i * 3] = h ? h.p[0] : 0; hpArr[i * 3 + 1] = h ? h.w : 0; hpArr[i * 3 + 2] = h ? h.p[2] : 0;
    hcArr[i * 3] = h ? h.c[0] : 0; hcArr[i * 3 + 1] = h ? h.c[1] : 0; hcArr[i * 3 + 2] = h ? h.c[2] : 0;
  }
  /* 半透明玻璃薄板 */
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  var Q = P_PLANE;
  gl.useProgram(Q); setProj(Q, L.stg.x, L.stg.y, L.stg.S * zoom);
  gl.uniformMatrix3fv(U(Q, "uView"), false, VIEW); gl.uniform1f(U(Q, "uDel"), ST.del);
  attr(Q, "aP", B.pl, 3); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); unbindAll();
  /* 等高线、星点粒子、粒子组成的项目（全部叠加发光） */
  gl.blendFunc(gl.ONE, gl.ONE);
  var P = P_PRJ;
  gl.useProgram(P); setProj(P, L.stg.x, L.stg.y, L.stg.S * zoom);
  gl.uniformMatrix3fv(U(P, "uView"), false, VIEW);
  gl.uniform1f(U(P, "uTime"), t); gl.uniform1f(U(P, "uDpr"), dpr); gl.uniform1f(U(P, "uPt"), L.narrow ? 2.0 : 1.85);
  gl.uniform1f(U(P, "uVerify"), ST.verY); gl.uniform1f(U(P, "uDel"), ST.del); gl.uniform1f(U(P, "uDis"), ST.dis);
  gl.uniform1f(U(P, "uFocus"), ST.focus); gl.uniform1f(U(P, "uFade"), 1);
  gl.uniform1fv(U(P, "uProg[0]"), progArr); gl.uniform3fv(U(P, "uCol[0]"), colArr);
  gl.uniform3fv(U(P, "uHP[0]"), hpArr); gl.uniform3fv(U(P, "uHC[0]"), hcArr);
  gl.uniform1f(U(P, "uGround"), 1);
  attr(P, "aP", B.gP, 3); attr(P, "aM", B.gM, 4);
  gl.uniform1f(U(P, "uLine"), 1); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, B.gI); gl.drawElements(gl.LINES, GROUND.ni, gl.UNSIGNED_SHORT, 0);
  gl.uniform1f(U(P, "uLine"), 0); gl.drawArrays(gl.POINTS, GROUND.dust0, GROUND.n - GROUND.dust0);
  unbindAll();
  gl.uniform1f(U(P, "uGround"), 2);
  attr(P, "aP", B.cP, 3); attr(P, "aM", B.cM, 4); gl.drawArrays(gl.POINTS, 0, CLOUD.n);
  unbindAll();
  gl.uniform1f(U(P, "uGround"), 0);
  attr(P, "aP", B.mP, 3); attr(P, "aM", B.mM, 4);
  gl.uniform1f(U(P, "uLine"), 1); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, B.mI); gl.drawElements(gl.LINES, m.ni, gl.UNSIGNED_SHORT, 0);
  gl.uniform1f(U(P, "uLine"), 0); gl.drawArrays(gl.POINTS, 0, m.n);
  unbindAll();
  /* 喷射光丝 */
  drawStrandsGL(t);
  /* 机械 */
  drawMeshes(t);
}
var ACC3 = AGENTS.map(function (a) { return hex3(a.c); });
function drawMeshes(t) {
  var P = P_MESH, i, j;
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(P);
  gl.uniform2f(U(P, "uRes"), glc.width, glc.height); gl.uniform1f(U(P, "uCam"), CAM); gl.uniform1f(U(P, "uTime"), t); gl.uniform1f(U(P, "uFade"), 1);
  for (i = 0; i < MO.length; i++) {
    var o = MO[i], pos = i === MASTER ? L.core : SPP[i], sc = (i === MASTER ? L.core.S : L.uS) * o.s;
    if (!pos || !o.view) continue;
    attr(P, "aP", o.bP, 3); attr(P, "aN", o.bN, 3); attr(P, "aMat", o.bM, 1);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, o.bI);
    gl.uniform2f(U(P, "uCtr"), pos.x * L.dpr, pos.y * L.dpr); gl.uniform1f(U(P, "uScl"), sc * L.dpr);
    gl.uniformMatrix3fv(U(P, "uObj"), false, o.view);
    var acc = i === MASTER ? [0.7, 0.85, 1.0] : ACC3[i];
    gl.uniform3f(U(P, "uAcc"), acc[0], acc[1], acc[2]);
    gl.uniform1f(U(P, "uAct"), i === MASTER ? MACT : pos.act);
    for (j = 0; j < o.parts.length; j++) {
      var pt = o.parts[j]; if (!pt.n) continue;
      gl.uniformMatrix3fv(U(P, "uPR"), false, pt.R || I3); gl.uniform3fv(U(P, "uPT"), pt.T || ZERO3);
      gl.drawElements(gl.TRIANGLES, pt.n, gl.UNSIGNED_SHORT, pt.i0 * 2);
    }
  }
  unbindAll();
  gl.disable(gl.DEPTH_TEST);
}
if (gl) glSetup();

/* =====================================================================
   13. 渲染循环
   ===================================================================== */
var last = 0;
function frame(ts) {
  requestAnimationFrame(frame);
  if (host.hidden || document.hidden || !appR) { last = 0; return; }
  var dt = last ? Math.min(0.05, (ts - last) / 1000) : 0.016;
  last = ts;
  var sdt = dt * (RM ? 0.6 : 1);
  now += sdt;
  if (!dragging) { yawDrag += yawVel * dt; pitchDrag += pitchVel * dt; yawVel *= Math.pow(0.04, dt); pitchVel *= Math.pow(0.04, dt); }
  VIEW = viewMat(dt);
  if (!ST.evv) updateState(sdt);
  computeSpiders(now);
  updateMachines(dt, now);
  var c = fx, d = L.dpr;
  c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, fxc.width, fxc.height);
  c.setTransform(d, 0, 0, d, 0, 0);
  c.globalCompositeOperation = "lighter";
  drawRain(c, now);
  drawCoreHud(c, now);
  drawDrag(c, now);
  drawBeam(c, now);
  stepDrops(sdt);
  drawDrops(c, sdt);
  drawSlabGlow(c, now);
  c.globalCompositeOperation = "source-over";
  drawStateLabel(c);
  c.globalCompositeOperation = "lighter";
  drawDeliverBeam(c, now);
  c.globalCompositeOperation = "source-over";
  c.globalCompositeOperation = "lighter";
  for (var i = 0; i < 8; i++) drawUnitFx(c, i, now);
  drawMasterFx(c, now);
  c.globalCompositeOperation = "source-over";
  drawLeaders(c);
  if (gl) drawGL(now);
  codeStep(dt);
  stepHeat(sdt);
  uiAcc += dt; beatAcc += dt; fpsAcc += dt; fpsN++; histAcc += dt;
  if (uiAcc > 0.12) { updateUI(uiAcc); uiAcc = 0; }
  if (histAcc > 0.14) { pushHist(); histAcc = 0; }
  if (beatAcc > 1.5) { beatAcc = Math.random() * 0.6; if (ST.evv || PHASES[ST.ph] !== "weave" || Math.random() < 0.5) heartbeat(); }
  if (fpsAcc > 0.5) { fpsVal = Math.round(fpsN / fpsAcc); fpsAcc = 0; fpsN = 0; setTxt($("sFps"), String(fpsVal)); }
}

/* =====================================================================
   14. 交互：拖动 / 滚轮 / 双击 / 视角 / 全屏 / 点织位聚焦
   ===================================================================== */
var dragging = false, lastX = 0, lastY = 0;
glc.addEventListener("pointerdown", function (e) { dragging = true; lastX = e.clientX; lastY = e.clientY; glc.classList.add("drag"); try { glc.setPointerCapture(e.pointerId); } catch (er) {} });
glc.addEventListener("pointermove", function (e) {
  if (!dragging) return;
  var dx = e.clientX - lastX, dy = e.clientY - lastY; lastX = e.clientX; lastY = e.clientY;
  yawDrag += dx * 0.006; pitchDrag = clamp(pitchDrag + dy * 0.004, -0.5, 0.9);
  yawVel = dx * 0.35; pitchVel = dy * 0.2;
});
function endDrag() { dragging = false; glc.classList.remove("drag"); }
glc.addEventListener("pointerup", endDrag); glc.addEventListener("pointercancel", endDrag);
function resetView() { yawDrag = 0; pitchDrag = 0; yawVel = 0; pitchVel = 0; zoom = 1; }
glc.addEventListener("dblclick", resetView);
glc.addEventListener("wheel", function (e) { e.preventDefault(); zoom = clamp(zoom * Math.exp(-e.deltaY * 0.0012), 0.7, 1.4); }, { passive: false });
function focusSec(i) { ST.focus = i; ST.focusT = 6; }
loomBox.addEventListener("click", function (e) { var b = e.target.closest(".lc"); if (b) focusSec(+b.getAttribute("data-s")); });
secsBox.addEventListener("click", function (e) { var b = e.target.closest(".sr"); if (b) focusSec(+b.getAttribute("data-s")); });
function syncButtons() { [].forEach.call(SR.querySelectorAll('[data-f="mode"]'), function (b) { b.textContent = MODES[modeI].zh; }); }
function act(name) {
  if (name === "mode") { modeI = (modeI + 1) % MODES.length; yawDrag = 0; pitchDrag = 0; yawVel = 0; pitchVel = 0; }
  else if (name === "full") {
    try {
      if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
      else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(function () { var b = SR.querySelector('[data-f="full"]'); b.textContent = "不支持"; setTimeout(function () { b.textContent = "全屏"; }, 1500); });
    } catch (e) { /* 部分窗口不允许全屏 */ }
  }
  syncButtons();
}
[].forEach.call(SR.querySelectorAll("[data-act]"), function (b) { var h = function () { act(b.getAttribute("data-act")); }; b.addEventListener("click", h); (opts.cleanups || []).push(function () { b.removeEventListener("click", h); }); });
var fullH = function () { var b = SR.querySelector('[data-f="full"]'); if (b) b.textContent = document.fullscreenElement ? "退出全屏" : "全屏"; };
document.addEventListener("fullscreenchange", fullH);
(opts.cleanups || []).push(function () { document.removeEventListener("fullscreenchange", fullH); });
var keyH = function (e) {
  if (host.hidden) return;
  var tag = (e.target && e.target.tagName) || "";
  if (/INPUT|TEXTAREA|SELECT/.test(tag) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "v" || e.key === "V") act("mode");
  if (e.key === "Escape" && ST.focus >= 0) ST.focus = -1;
};
document.addEventListener("keydown", keyH);
(opts.cleanups || []).push(function () { document.removeEventListener("keydown", keyH); });

/* ---------- 开场：先量容器再建几何，宽容器直接用整块板面 ---------- */
renderDeliv();
layout();
planJob(); syncCols(); buildJobDom(); buildStrands(); uploadModel();
ST.jobT0 = 0;
enterPhase();
for (var w = 0; w < 4; w++) heartbeat();
setTxt($("clock"), hms()); clockTimer = setInterval(function () { if (!host.hidden) setTxt($("clock"), hms()); }, 1000);
(opts.cleanups || []).push(function () { clearInterval(clockTimer); });
syncButtons();
var roT = 0;
var ro = new ResizeObserver(function () { clearTimeout(roT); roT = setTimeout(layout, 60); });
ro.observe(host);
(opts.cleanups || []).push(function () { ro.disconnect(); clearTimeout(roT); });
if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { layout(); });
layout();
for (var w2 = 0; w2 < 24; w2++) pushHist();
// 调试用：host.__jump('weave') / .__next() / .__ff(5)
  api.__gwReplaceData = function (data) {
    data = data || {};
    if (!data.jobs || !data.jobs.length) return;
    for (var q = 0; q < Math.min(data.jobs.length, JOBS.length); q++) {
      JOBS[q] = data.jobs[q];
    }
    if (ST.job >= JOBS.length) ST.job = 0;
    data.agents = Array.isArray(data.agents) ? data.agents : [];
    /* 真实事件：按 id 去重后留在 LIVE_EVENTS，供滚动条与缺陷复检使用 */
    if (data.events && data.events.length) {
      var keep = [], has = Object.create(null);
      (data.events || []).forEach(function (x) { if (x && x.id && !has[x.id]) { has[x.id] = 1; keep.push(x); } });
      LIVE_EVENTS = keep.slice(0, 40).map(function (x) { x.stage = typeof x.stage === "number" ? x.stage : EV_STAGES.indexOf(evStage(x)); return x; });
    }
    /* 真实事件到达即入交付记录（交付台上织出的就是刚完成的那一条），宿主重推不会重复插 */
    for (var dq = (data.events || []).length - 1; dq >= 0; dq--) {
      var de = data.events[dq];
      if (!de || !de.id || seenEv[String(de.id)] || !(de.ok || de.ts)) continue;
      DELIV.unshift({ t: gwClock(de.ts), id: "FLOW-" + de.id, title: gwTrunc(gwText(de.client, "调用端") + " → " + gwText(de.account, "账号") + " · " + gwText(de.quotaModel || de.model, "模型"), 30), d: gwText(de.ms, "0") + "ms", fresh: true });
    }
    if (DELIV.length > 4) DELIV.length = 4;
    if (DELIV.length) renderDeliv();
    for (var g = 0; g < Math.min(data.agents.length, AGENTS.length); g++) {
      AGENTS[g] = data.agents[g];
    }
    AGI = {}; AGENTS.forEach(function (a, i) { AGI[a.id] = i; });
    refreshAgentLabels();
    /* 第一次收到真实事件：把组件自带的默认排程换成真实请求清单，让织片/代码/交付都指向真实请求 */
    if (!ST.evv && data.events && data.events.length) {
      JOBS.length = 0;
      for (var rj = 0; rj < data.jobs.length; rj++) JOBS.push(data.jobs[rj]);
      ST.job = 0; ST.ph = 0; ST.t = 0; ST.jobT0 = now; DROPS.length = 0; SPL.length = 0;
      planJob(); uploadModel(); syncCols(); buildJobDom(); buildStrands();
      ST.evv = data.events.length;
      syncButtons();
    }
    /* 实时模式下宿主每 2 秒重推同一批 job：不再重建卡片 DOM，避免每轮重置进度与焦点 */
    if (ST.evv && ST.job >= JOBS.length) ST.job = 0;
    // 遥测落地：即使本次没有新事件，顶部真实数字也必须刷新
    if (data.telemetry) { TEL = data.telemetry; renderDeliv(); }
    // 交付记录由组件按事件到达顺序自己入队，宿主重复推送同一条不会再插一次
    if (!data.events || !data.events.length) {
      LOG = [];
      if (logBox) logBox.innerHTML = '<div class="lr"><span>--:--</span><span class="x">暂无流转事件</span></div>';
      return;
    }
    /* 宿主每次推送整个事件列表，最新在前：按时间正序补新、最旧的插到顶部，否则 6 条永远不变 */
    var changed = [], fresh = [], q;
    for (q = data.events.length - 1; q >= 0; q--) {
      var ev0 = data.events[q], eid = String(ev0.id);
      if (!ev0.id || !seenEv[eid]) fresh.push(ev0);
    }
    for (q = 0; q < fresh.length; q++) seenEv[String(fresh[q].id)] = 1;
    ST.evv = data.events.length;
    for (var e = 0; e < fresh.length; e++) {
      var ev = fresh[e];
      changed.push({ t: gwText(ev.time, hms().slice(0, 5)), a: null, v: ev.ok ? "OK" : "FAIL", x: gwText(ev.client, "调用端") + " → " + gwText(ev.account, "账号") + " · " + gwText(ev.quotaModel || ev.model, "模型"), fresh: true });
    }
    if (changed.length) {
      LOG = changed.concat(LOG).slice(0, 14);
      logBox.innerHTML = LOG.map(function (r) { var who = r.a == null ? '<span class="a" style="--c:#9cd0ff">GW</span>' : '<span class="a" style="--c:' + AGENTS[r.a].c + '">U' + pad(r.a + 1, 2) + "</span>"; return '<div class="lr' + (r.fresh ? ' fresh' : '') + '"><span>' + r.t + "</span>" + who + '<span class="x">' + esc(r.v + " · " + r.x) + "</span></div>"; }).join("");
      LOG.forEach(function (r) { r.fresh = false; });
    }
  };
api.__jump = function (phase) {
  var i = PHASES.indexOf(phase), n = job().secs.length, q; if (i < 0) return;
  for (q = 0; q < n; q++) { var dn = i > 2; ST.prog[q] = dn ? 1 : 0; ST.doneF[q] = dn ? 1 : 0; ST.startF[q] = dn ? 1 : 0; }
  ST.ph = i; ST.t = 0; ST.grow = 1; ST.desc = 1; enterPhase();
};
api.__next = function () { nextJob(); };
api.__ff = function (sec) { for (var t = 0; t < sec; t += 0.05) { now += 0.05; updateState(0.05); computeSpiders(now); updateMachines(0.05, now); stepDrops(0.05); codeStep(0.05); } };
api.__st = function () { var m = curModel(); return { job: job().id, live: ST.evv ? liveProgress() : null, phase: PHASES[ST.ph], t: ST.t, pts: m.n, idx: m.ni, ground: GROUND.n, mesh: MO.map(function (o) { return o.V.length / 3; }).join(","), prog: ST.prog.slice(), heads: HEADS.map(function (h) { return [+h.p[0].toFixed(2), +h.w.toFixed(2), +h.p[2].toFixed(2)]; }) }; };
var stopped = false, rafId = 0, clockTimer = 0;
function safeFrame(ts) { if (stopped) return; frame(ts); rafId = requestAnimationFrame(safeFrame); }
api.__gwStop = function () { if (stopped) return; stopped = true; if (rafId) cancelAnimationFrame(rafId); if (clockTimer) { clearInterval(clockTimer); clockTimer = 0; } (opts.cleanups || []).forEach(function (fn) { try { fn(); } catch (e) {} }); if (gl) { try { var lose = gl.getExtension("WEBGL_lose_context"); if (lose) lose.loseContext(); } catch (e) {} gl = null; } };
rafId = requestAnimationFrame(safeFrame);
/* 时钟每秒独立更新：`host.hidden` 时挂起，但不再临时 new 一个 setInterval 且不留句柄 */
return api;
}
function gwTrunc(v, n) { var s = gwText(v, ''); return s.length > n ? s.slice(0, n) + '…' : s; }
function gwText(v, fallback) { var s = v == null ? '' : String(v); return s.trim() || fallback; }
/* 事件时间只有数字 ts（毫秒时间戳），统一换算成上海时区的 HH:MM */
function gwClock(ts) {
  var n = Number(ts);
  if (!isFinite(n) || n <= 0) return "--:--";
  if (n < 1e12) n = n * 1000;
  var d = new Date(n + 8 * 3600 * 1000);
  var hh = d.getUTCHours(), mm = d.getUTCMinutes();
  return (hh < 10 ? "0" : "") + hh + ":" + (mm < 10 ? "0" : "") + mm;
}
function gwColor(i) { var palette = ['#8fe3b9','#8cc8ff','#f2b872','#f0a6c4','#72d4d0','#b9a6ff','#d6df7c','#ff9f8c']; return palette[i % palette.length]; }
function gwCeil(n, size) { return Math.max(1, Math.ceil((Number(n) || 0) / size)); }
function gwLabel(value, prefix) { var s = gwText(value, ''); return s ? prefix + s.slice(0, 8) : ''; }
/* 6 种织机造型（MODEL_DEFS 的键）：挂载时就要逐一建模，空列表会直接让 mountLoom 抛错 */
var JOB_KINDS = ['bridge', 'stadium', 'web', 'drone', 'dc', 'pagoda'];

function gwMapData(data) {
  var CJK = /[\u3400-\u9fff]/;
  function trunc(v, n) { var s = gwText(v, ''); return s.length > n ? s.slice(0, n) + '…' : s; }
  function en(v) { var s = gwText(v, ''); return CJK.test(s) ? 'CN' : s.toUpperCase().replace(/[^A-Z0-9]+/g, '-').slice(0, 16) || 'ITEM'; }

  var d = data || {};
  var accounts = Array.isArray(d.accounts) ? d.accounts : [];
  var events = Array.isArray(d.events) ? d.events : [];
  var usage = d.usage || {};
  var groups = Array.isArray(usage.groups) ? usage.groups : (Array.isArray(d.groups) ? d.groups : []);
  var summary = usage.summary || d.summary || null;

  /* 模型名：分组 key（groupBy=model 的真实模型）→ 账号模型清单 → 事件里回显的模型 */
  var modelNames = [], seen = Object.create(null);
  function pushModel(v) { var s = gwText(v, ''); if (s && !seen[s]) { seen[s] = 1; modelNames.push(s); } }
  for (var j = 0; j < groups.length; j++) pushModel(groups[j].key || groups[j].model || groups[j].name);
  /* 分组缺省时才退回账号/事件里的模型名，避免同屏混入两套口径 */
  if (!modelNames.length) {
    for (var a0 = 0; a0 < accounts.length; a0++) pushModel(accounts[a0].models && accounts[a0].models[0]);
  }
  if (!modelNames.length) {
    for (var i = 0; i < events.length; i++) pushModel(events[i].quotaModel || events[i].model);
  }
  if (!modelNames.length) modelNames.push('暂无数据');
  if (modelNames.length > 8) modelNames = modelNames.slice(0, 8);

  var palette = ['#8fe3b9','#8cc8ff','#f2b872','#f0a6c4','#72d4d0','#b9a6ff','#d6df7c','#ff9f8c'];
  var agents = modelNames.map(function (name, idx) { return { id: 'model-' + idx, role: trunc(name, 12), c: palette[idx], beat: ['映射真实请求', '模型通道在线', '等待新事件'] }; });

  /* 实时请求项目：工位 0 是进行中，1..4 是已交付（最新在前）。事件是按时间正序推来的，最新在末尾 */
  /* kind 必须落在 MODEL_DEFS 里：组件只为这 6 种造型定义了建模函数，写错会整屏挂载失败 */
  var slotCount = 5, kindList = JOB_KINDS.slice(0, 5);
  var pool = accounts.length ? accounts : [{ nickname: '暂无数据' }];
  var jobs = [], usedAg = {}, seq = 0;
  for (var b = 0; b < slotCount; b++) {
    var secs = [], evi = events.length - 1 - b;
    for (var s = 0; s < 5; s++) {
      var ev = evi >= 0 ? events[evi] : null;
      if (ev) evi -= 5;
      var slot = pool[(ev ? Number(ev.id) || 0 : b * 5 + s) % pool.length];
      var label = gwText((ev && ev.account) || slot.nickname || slot.id, '暂无数据');
      var what = ev ? gwText(ev.quotaModel || ev.model, '等待流转') + ' · ' + (ev.ok ? '成功' : gwText(ev.errorKind, '失败')) : '等待流转';
      var ai = b * 5 + s, guard = 0;
      while (usedAg[ai % agents.length] && guard < agents.length) { ai++; guard++; }
      usedAg[ai % agents.length] = 1;
      secs.push({ n: trunc(label, 5), en: en(label), task: trunc(what, 28), ag: 'model-' + (ai % agents.length), id: ev && ev.id ? ev.id : null, ok: ev ? !!ev.ok : null, credit: ev ? Number(ev.credit) || 0 : 0, ms: ev ? Number(ev.ms) || 0 : 0, stage: ev ? ev.stage | 0 : 0 });
    }
    seq = Math.max(seq, secs.reduce(function (mx, x) { return x.id ? Math.max(mx, Number(x.id)) : mx; }, 0));
    var latest = secs.filter(function (x) { return x.id; }).sort(function (x, y) { return y.id - x.id; })[0];
    jobs.push({
      id: 'FLOW-' + String(latest ? latest.id : b + 1).padStart(4, '0'),
      title: latest ? trunc(gwText(latest.task, '实时流转'), 26) : '等待真实事件',
      kind: kindList[b % kindList.length], kindName: 'FLOW 实时流转', check: agents[b % agents.length].id, secs: secs,
      t0: latest ? Number(latest.ms) || 0 : 0, ok: latest ? latest.ok : null, credit: latest ? latest.credit : 0,
    });
  }

  /* 交付记录：事件只有数字 ts，时间必须由 ts 换算，不能读不存在的 e.time */
  var delivery = {
    list: events.slice(0, 8).map(function (e, i) {
      return {
        t: gwClock(e.ts || e.createdAt || e.at),
        id: 'FLOW-' + (e.id || i + 1),
        title: trunc(gwText(e.client, '调用端') + ' → ' + gwText(e.account, '账号') + ' · ' + gwText(e.quotaModel || e.model, '模型'), 30),
        d: gwText(e.ms, '0') + 'ms',
      };
    }),
  };

  /* 遥测：今日成功 / 今日积分 / 今日请求，只从 summary 取，缺省 0 */
  var telemetry = {
    deliv: Number(summary && (summary.ok != null ? summary.ok : summary.requests)) || 0,
    silk: Number(summary && (summary.credit != null ? summary.credit : summary.totalCredit)) || 0,
    knots: Number(summary && (summary.requests != null ? summary.requests : summary.totalRequests)) || 0,
  };

  var normalizedEvents = events.slice(0, 200).map(function (e) {
    var out = Object.assign({}, e);
    out.time = gwClock(e.ts || e.createdAt || e.at);
    if (out.stage == null) {
      var ms = Number(e.ms) || 0;
      out.stage = e.ok === false ? 3 : ms >= 30000 ? 2 : ms >= 5000 ? 1 : 0;
    }
    return out;
  });
  return { agents: agents, jobs: jobs, delivery: delivery, telemetry: telemetry, events: normalizedEvents };
}
window.GwWorksFlowWall = {
  mount: function (host, opts) {
    var config = opts || {};
    var initial = gwMapData(config);
    var shadow = document.createElement("div");
    /* 高度交给宿主：宿主给了高度就用（calc(100vh-170px) 这类），没给就按宽度 16:9 自撑 */
    shadow.style.cssText = "width:100%;height:100%;position:relative;overflow:hidden;border-radius:12px;border:1px solid #2a3542;background:#060c14";
    host.appendChild(shadow);
    var root = shadow.attachShadow ? shadow.attachShadow({ mode: "open" }) : shadow;
    root.innerHTML = GW_WORKS_CSS + GW_WORKS_HTML;
    var cleanups = [];
    var SR = { getElementById: function (id) { return root.getElementById(id); }, querySelector: function (q) { return root.querySelector(q); }, querySelectorAll: function (q) { return root.querySelectorAll(q); } };
    var mountAgents = (initial.agents || []).slice(0, 8);
    var fillColors = ['#8fe3b9','#8cc8ff','#f2b872','#f0a6c4','#72d4d0','#b9a6ff','#d6df7c','#ff9f8c'];
    while (mountAgents.length < 8) {
      var idx = mountAgents.length;
      mountAgents.push({ id: 'model-' + idx, role: '空闲模型位', c: fillColors[idx], beat: ['等待接入', '保持待命', '轮转槽位'] });
    }
    var api = mountLoom(shadow, SR, { agents: mountAgents, jobs: initial.jobs, delivery: initial.delivery, telemetry: initial.telemetry, cleanups: cleanups });
    var FAIL_TEXT = "当前浏览器无法启用 WebGL，WORKS 数据面板仍会刷新。";
    var fail = root.querySelector(".glfail");
    if (fail) { fail.textContent = FAIL_TEXT; fail.hidden = true; }
    function ingest(data) {
      var next = gwMapData(data);
      if (!api.__gwReplaceData) return;
      api.__gwReplaceData(next);
    }
    // 数据只由宿主（ui.html 的 syncFlowWall）推送；组件自己再起轮询会与宿主双写、反复重建 DOM
    api.ingest = ingest;
    var oldDestroy = api && api.destroy;
    api.destroy = function () {
      if (api._timer) clearInterval(api._timer);
      if (api.__gwStop) api.__gwStop();
      while (shadow.firstChild) shadow.removeChild(shadow.firstChild);
      if (host.firstChild === shadow) host.removeChild(shadow);
    };
    return api;
  },
  // 映射函数导出：供离线单测覆盖数据契约（不参与运行时逻辑）
  __mapData: gwMapData
};
})();
