// lib/presets.mjs — 预设节点优先级列表（首选 N 个，按顺序降级，全挂回落自动选优）
//
// 语义：
//   列表 = 有序的节点 tag。tick 时从第一个开始实测，第一个可用就用它；
//   不可用（超时 / 延迟超过阈值 / 已拉黑 / 已从订阅消失）就试下一个；
//   全部不可用 -> 把 selector 切回 'auto'，交给 urltest 自动选优。
//
// 为什么不用 urltest 直接搞定：
//   urltest 只按"最快"选，不看你的偏好。预设让你钉住想要的节点顺序
//   （比如固定东京几个、避开美国高延迟），挂了才降级。
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class PresetManager {
  /**
   * @param {object} opt
   * @param {import('./core.mjs').CoreManager} opt.core
   * @param {string} opt.dataFile  presets.json 路径
   * @param {function} opt.getNodes  返回当前可用节点 [{tag, ...}]（已排除拉黑）
   * @param {string} opt.testUrl
   */
  constructor({ core, dataFile, getNodes, testUrl }) {
    this.core = core;
    this.dataFile = dataFile;
    this.getNodes = getNodes;
    this.testUrl = testUrl || 'https://www.gstatic.com/generate_204';
    this.timer = null;
    this.lastResult = null;
    this.ticks = 0;

    const def = { enabled: false, list: [], checkSec: 45, maxDelay: 2000, current: null };
    let saved = {};
    try {
      if (existsSync(dataFile)) saved = JSON.parse(readFileSync(dataFile, 'utf8').replace(/^\uFEFF/, ''));
    } catch { saved = {}; }
    this.state = { ...def, ...saved };
  }

  save() {
    try {
      mkdirSync(dirname(this.dataFile), { recursive: true });
      writeFileSync(this.dataFile, JSON.stringify(this.state, null, 2), 'utf8');
    } catch { }
  }

  /** 供 API 返回的快照 */
  snapshot() {
    const existing = new Set((this.getNodes() || []).map((n) => n.tag));
    return {
      enabled: this.state.enabled,
      checkSec: this.state.checkSec,
      maxDelay: this.state.maxDelay,
      current: this.state.current,
      list: this.state.list.map((tag, i) => ({
        index: i,
        tag,
        exists: existing.has(tag),
      })),
      lastResult: this.lastResult,
      ticks: this.ticks,
    };
  }

  /** 更新设置（list / enabled / checkSec / maxDelay） */
  update(patch = {}) {
    if (Array.isArray(patch.list)) {
      // 去重 + 去掉空值
      this.state.list = [...new Set(patch.list.map((x) => String(x || '').trim()).filter(Boolean))];
    }
    if (typeof patch.enabled === 'boolean') this.state.enabled = patch.enabled;
    if (patch.checkSec) this.state.checkSec = Math.max(15, Number(patch.checkSec) || 45);
    if (patch.maxDelay) this.state.maxDelay = Math.max(200, Number(patch.maxDelay) || 2000);
    this.save();
    this.restartTimer();
    // 启用时立刻跑一次，别等一个周期
    if (this.state.enabled) this.tick().catch(() => { });
    return this.snapshot();
  }

  restartTimer() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (!this.state.enabled) return;
    this.timer = setInterval(() => { this.tick().catch(() => { }); }, this.state.checkSec * 1000);
    if (this.timer.unref) this.timer.unref();
  }

  start() { this.restartTimer(); }

  /** 当前 selector 指向谁 */
  async currentSelector() {
    const ps = await this.core.proxies();
    if (!ps || !ps['proxy']) return null;
    const sel = ps['proxy'].now;
    if (sel === 'auto') return { sel: 'auto', effective: ps['auto']?.now || null };
    return { sel, effective: sel };
  }

  async fallbackAuto(reason) {
    const cur = await this.currentSelector();
    if (!cur || cur.sel !== 'auto') await this.core.select('proxy', 'auto');
    this.state.current = null;
    this.save();
    return { mode: 'auto', reason, at: Date.now() };
  }

  /**
   * 一次巡检：找到第一个可用的预设节点并钉住；都不行就回落 auto。
   * 省流：当前钉子节点还活着时只花一次 delay 探测。
   */
  async tick(force = false) {
    if (!this.state.enabled && !force) return { skipped: 'disabled' };
    if (!this.core.running) return { skipped: 'kernel-down' };

    const nodes = this.getNodes() || [];
    const exists = new Map(nodes.map((n) => [n.tag, n]));
    // 过滤掉：已从订阅消失 / 已拉黑（getNodes 已排除拉黑）
    const queue = this.state.list.filter((t) => exists.has(t));
    const missing = this.state.list.filter((t) => !exists.has(t));

    if (!queue.length) {
      this.lastResult = await this.fallbackAuto('no-valid-presets');
      this.ticks++;
      return { ...this.lastResult, missing };
    }

    // 严格按队列顺序：从第 1 个开始找"第一个可用"的，它才是目标。
    // （不做"当前还活着就保持"，否则把高优先级节点恢复回来也不会自动回切。）
    // 省流设计：当前已经站在第 N 位且前 N-1 个都不可用时，这一轮探测次数就是 N。
    const cur = await this.currentSelector();
    const curSel = cur && cur.sel !== 'auto' ? cur.sel : null;
    const skipped = [];

    for (const tag of queue) {
      const d = await this.core.delay(tag, this.testUrl, Math.min(4500, this.state.maxDelay));
      if (d != null && d <= this.state.maxDelay) {
        if (curSel !== tag) {
          await this.core.select('proxy', tag);
          const why = skipped.length ? `（跳过 ${skipped.length} 个不可用）` : '';
          this.core.push('info', `预设：切换到 ${tag}（${d}ms）${why}`);
        }
        this.state.current = tag;
        this.lastResult = {
          mode: 'preset', tag, delay: d, kept: curSel === tag,
          skipped, at: Date.now(),
        };
        this.save();
        this.ticks++;
        return { ...this.lastResult, missing };
      }
      skipped.push({ tag, delay: d });
    }

    // 全军覆没 -> 自动选优
    if (skipped.length) {
      this.core.push('warn', `预设节点全部不可用（${skipped.map((s) => s.tag).join(', ')}），回落到自动选优`);
    }
    this.lastResult = await this.fallbackAuto('all-presets-down');
    this.lastResult.skipped = skipped;
    this.ticks++;
    return { ...this.lastResult, missing };
  }

  status() {
    return {
      enabled: this.state.enabled,
      count: this.state.list.length,
      current: this.state.current,
      checkSec: this.state.checkSec,
      maxDelay: this.state.maxDelay,
      lastResult: this.lastResult,
      ticks: this.ticks,
    };
  }
}
