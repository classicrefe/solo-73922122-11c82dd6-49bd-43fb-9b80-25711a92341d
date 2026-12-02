// 课堂听写台 —— 出题流程状态机。
// 纯逻辑，不碰 DOM / Audio / 真实定时器，全部通过 EngineDeps 注入，方便单测。
//
// 规则（来自需求）：
//  1. 每题播两遍，两遍之间留白至少 gapSeconds 秒；播完两遍才推进题号。
//  2. 出题中可插播一道“已出过的”题，插播只播一遍。
//  3. 插播结束接回原题：
//     - 打断的是播音 → 从被打断的那一遍开头重播；
//     - 打断的是留白 → 补完留白剩余时间再播第二遍。
//  4. 插播中另选一题 → 立即切到新选的题，接回位置仍按第一次插播前算。
//  5. 待出题的录音打不开 → 停在本题，老师换好文件后点“重试”。

export type Pass = 1 | 2;

export type EngineState =
  | { kind: 'loading' } // 正在载入本题录音
  | { kind: 'ready' } // 录音就绪，等老师点播
  | { kind: 'playing'; pass: Pass } // 正在播第几遍
  | { kind: 'gap' } // 两遍之间的留白中
  | { kind: 'inserting'; insertIndex: number } // 插播中（本题暂停）
  | { kind: 'error'; message: string; autoPlayOnRetry: boolean } // 本题录音打不开
  | { kind: 'done' }; // 全部出完

// 插播结束后要接回的位置（在第一次插播时拍快照，插播中再选题不改快照）
export type ResumePoint =
  | { kind: 'ready' } // 打断时本题还没开播 → 回到待播
  | { kind: 'replayPass'; pass: Pass } // 打断的是播音 → 那一遍从头重播
  | { kind: 'gap'; remainingMs: number } // 打断的是留白 → 补完剩余时间
  | { kind: 'error'; message: string; autoPlayOnRetry: boolean } // 打断时本题处于打不开状态
  | { kind: 'done' }; // 打断时已全部出完

export interface EngineDeps {
  /** 载入第 index 题的主音频；cacheBust 用于“换文件重试”时绕过缓存 */
  loadMain(index: number, cacheBust: boolean): void;
  /** 主音频从头开始播 */
  playMainFromStart(): void;
  pauseMain(): void;
  /** 播插播题（第 index 题），只播一遍 */
  playInsert(index: number): void;
  stopInsert(): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
  onChange(): void;
}

export class Engine {
  /** 题目（WAV 文件名），按出题顺序 */
  questions: string[] = [];
  /** 当前题下标；全部出完时等于 questions.length */
  currentIndex = 0;
  /** 已出过的题（按文件名记），只有它们能被插播 */
  asked: Set<string> = new Set();
  state: EngineState = { kind: 'loading' };
  /** 给界面看的临时提示（如“插播的录音打不开”） */
  notice: string | null = null;

  private deps: EngineDeps;
  private gapMs: number;
  private resumePoint: ResumePoint | null = null;
  /** 载入完成后要做什么：就绪待命，还是直接开播（老师在载入中就点了播放/重试） */
  private afterLoad: 'ready' | 'play' = 'ready';
  private gapEndsAt = 0;
  private gapTimer: unknown = null;

  constructor(deps: EngineDeps, questions: string[], gapSeconds: number) {
    this.deps = deps;
    this.gapMs = Math.max(0, Math.round(gapSeconds * 1000));
    this.questions = questions.slice();
    this.beginLoad();
  }

  get currentName(): string | null {
    return this.currentIndex >= 0 && this.currentIndex < this.questions.length
      ? this.questions[this.currentIndex]
      : null;
  }

  /** 插播快照（界面用来显示“结束后接回哪里”） */
  get resume(): ResumePoint | null {
    return this.resumePoint;
  }

  /** 留白剩余毫秒：留白中取实时值；插播打断留白时取快照里的剩余值 */
  get gapRemainingMs(): number {
    if (this.state.kind === 'gap') {
      return Math.max(0, this.gapEndsAt - this.deps.now());
    }
    if (this.state.kind === 'inserting' && this.resumePoint?.kind === 'gap') {
      return this.resumePoint.remainingMs;
    }
    return 0;
  }

  setGapSeconds(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    this.gapMs = Math.max(0, Math.round(seconds * 1000));
    this.changed();
  }

  /** 刷新题目列表：按文件名保住当前题和“已出”记录；当前题身份变了就重新载入 */
  refreshList(names: string[]): void {
    const prevCurrent = this.currentName;
    const wasDone = this.state.kind === 'done';
    this.questions = names.slice();
    if (prevCurrent != null && names.includes(prevCurrent)) {
      this.currentIndex = names.indexOf(prevCurrent);
    } else if (wasDone) {
      // 出完后又补了新文件：从下一道没出的题继续
      this.currentIndex = Math.min(this.currentIndex, names.length);
    } else {
      this.currentIndex = Math.min(this.currentIndex, Math.max(0, names.length - 1));
    }
    this.asked = new Set([...this.asked].filter((n) => names.includes(n)));

    const st = this.state.kind;
    if (st === 'done') {
      if (this.currentIndex < this.questions.length) this.beginLoad();
    } else if (
      (st === 'loading' || st === 'ready' || st === 'error') &&
      this.currentName !== prevCurrent
    ) {
      this.beginLoad();
    }
    this.changed();
  }

  /** 主音频载入成功 */
  audioReady(): void {
    if (this.state.kind !== 'loading') return;
    if (this.afterLoad === 'play') this.startPass(1);
    else this.state = { kind: 'ready' };
    this.changed();
  }

  /** 主音频打不开（载入失败或播音中途出错）：停在本题，等老师换文件重试 */
  audioLoadFailed(message: string): void {
    const st = this.state;
    if (st.kind === 'loading') {
      this.state = { kind: 'error', message, autoPlayOnRetry: this.afterLoad === 'play' };
    } else if (st.kind === 'playing' || st.kind === 'gap') {
      this.clearGapTimer();
      this.state = { kind: 'error', message, autoPlayOnRetry: false };
    } else {
      return;
    }
    this.changed();
  }

  /** 老师点“播放本题” */
  pressPlay(): void {
    const st = this.state;
    if (st.kind === 'ready') {
      this.notice = null;
      this.startPass(1);
    } else if (st.kind === 'loading') {
      this.afterLoad = 'play'; // 载好即播
    } else {
      return;
    }
    this.changed();
  }

  /** 主音频一遍播完 */
  mainEnded(): void {
    const st = this.state;
    if (st.kind !== 'playing') return;
    if (st.pass === 1) this.beginGap(this.gapMs);
    else this.completeQuestion();
    this.changed();
  }

  /** 老师点某道已出题的“插播” */
  pressInsert(qIndex: number): void {
    const name = this.questions[qIndex];
    if (name == null || !this.asked.has(name)) return; // 只能插播已出过的题
    const st = this.state;

    if (st.kind === 'inserting') {
      // 插播中另选一题：切到新选的；接回位置不动，仍按第一次插播前算
      this.state = { kind: 'inserting', insertIndex: qIndex };
      this.deps.playInsert(qIndex);
      this.changed();
      return;
    }

    let resume: ResumePoint;
    switch (st.kind) {
      case 'ready':
        resume = { kind: 'ready' };
        break;
      case 'playing':
        this.deps.pauseMain();
        resume = { kind: 'replayPass', pass: st.pass };
        break;
      case 'gap': {
        const remainingMs = Math.max(0, this.gapEndsAt - this.deps.now());
        this.clearGapTimer();
        resume = { kind: 'gap', remainingMs };
        break;
      }
      case 'error':
        resume = { kind: 'error', message: st.message, autoPlayOnRetry: st.autoPlayOnRetry };
        break;
      case 'done':
        resume = { kind: 'done' };
        break;
      default:
        return; // loading 中不响应插播
    }

    this.resumePoint = resume;
    this.state = { kind: 'inserting', insertIndex: qIndex };
    this.deps.playInsert(qIndex);
    this.changed();
  }

  /** 插播一遍播完：接回原题 */
  insertEnded(): void {
    if (this.state.kind !== 'inserting') return;
    this.deps.stopInsert();
    this.resumeOriginal();
    this.changed();
  }

  /** 插播的录音打不开：提示一下，照样接回原题 */
  insertFailed(): void {
    if (this.state.kind !== 'inserting') return;
    this.deps.stopInsert();
    this.notice = '插播的录音打不开，已接回原题。';
    this.resumeOriginal();
    this.changed();
  }

  /** 老师换好文件后点“重试” */
  retry(): void {
    const st = this.state;
    if (st.kind !== 'error') return;
    this.notice = null;
    this.beginLoad(st.autoPlayOnRetry, true);
    this.changed();
  }

  /** 浏览器拦下程序播放（极少见）：回到待播，请老师再点一次 */
  playBlocked(): void {
    if (this.state.kind !== 'playing') return;
    this.notice = '浏览器拦下了自动播放，请再点一次「播放本题」。';
    this.state = { kind: 'ready' };
    this.changed();
  }

  // ---- 内部 ----

  private beginLoad(autoPlay = false, cacheBust = false): void {
    this.clearGapTimer();
    this.afterLoad = autoPlay ? 'play' : 'ready';
    this.state = { kind: 'loading' };
    if (this.currentName != null) {
      this.deps.loadMain(this.currentIndex, cacheBust);
    }
  }

  private startPass(pass: Pass): void {
    this.state = { kind: 'playing', pass };
    this.deps.playMainFromStart();
  }

  private beginGap(ms: number): void {
    this.clearGapTimer();
    this.gapEndsAt = this.deps.now() + ms;
    this.state = { kind: 'gap' };
    this.gapTimer = this.deps.setTimeout(() => {
      this.gapTimer = null;
      this.startPass(2);
      this.changed();
    }, ms);
  }

  /** 两遍都播完：本题记为“已出”，推进题号，预载下一题 */
  private completeQuestion(): void {
    const name = this.currentName;
    if (name != null) this.asked.add(name);
    this.currentIndex += 1;
    if (this.currentIndex >= this.questions.length) {
      this.currentIndex = this.questions.length;
      this.state = { kind: 'done' };
    } else {
      this.beginLoad();
    }
  }

  private resumeOriginal(): void {
    const r = this.resumePoint;
    this.resumePoint = null;
    switch (r?.kind) {
      case 'ready':
        this.state = { kind: 'ready' };
        break;
      case 'replayPass':
        this.startPass(r.pass); // 打断的是播音：从那一遍开头播
        break;
      case 'gap':
        this.beginGap(r.remainingMs); // 打断的是留白：补完剩余时间
        break;
      case 'error':
        this.state = { kind: 'error', message: r.message, autoPlayOnRetry: r.autoPlayOnRetry };
        break;
      case 'done':
        this.state = { kind: 'done' };
        break;
      default:
        this.state = { kind: 'ready' };
        break;
    }
  }

  private clearGapTimer(): void {
    if (this.gapTimer !== null) {
      this.deps.clearTimeout(this.gapTimer);
      this.gapTimer = null;
    }
  }

  private changed(): void {
    this.deps.onChange();
  }
}
