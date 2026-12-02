import { Engine } from './engine';
import type { EngineState, ResumePoint } from './engine';
import './style.css';

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`找不到元素 #${id}`);
  return el as T;
}

const els = {
  gapSeconds: $<HTMLInputElement>('gap-seconds'),
  refresh: $<HTMLButtonElement>('refresh-list'),
  title: $('current-title'),
  status: $('current-status'),
  play: $<HTMLButtonElement>('play-btn'),
  retry: $<HTMLButtonElement>('retry-btn'),
  notice: $('notice'),
  banner: $('insert-banner'),
  bannerName: $('insert-name'),
  bannerResume: $<HTMLElement>('insert-resume'),
  list: $('question-list'),
  empty: $('empty-hint'),
};

// ---- 音频元素：主音频（当前题）与插播音频各一个，互不抢 src ----
const mainAudio = new Audio();
const insertAudio = new Audio();
mainAudio.preload = 'auto';
insertAudio.preload = 'auto';

// 引擎每次载入/插播都会给一个代际令牌；音频事件带令牌回传，
// 旧载入/旧插播迟到的事件会被引擎丢弃，不会串到新题上。
let mainToken = 0;
let insertToken = 0;

let engine: Engine;

function audioUrl(name: string, cacheBust: boolean): string {
  return '/audio/' + encodeURIComponent(name) + (cacheBust ? `?t=${Date.now()}` : '');
}

function mediaErrorText(err: MediaError | null): string {
  switch (err?.code) {
    case MediaError.MEDIA_ERR_ABORTED:
      return '载入被取消';
    case MediaError.MEDIA_ERR_NETWORK:
      return '网络错误，文件没取到';
    case MediaError.MEDIA_ERR_DECODE:
      return '文件损坏或不是有效的 WAV';
    case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
      return '文件打不开或格式不支持';
    default:
      return '未知错误';
  }
}

async function fetchQuestions(): Promise<string[]> {
  const res = await fetch('/api/questions', { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { questions: { name: string }[] };
  return data.questions.map((q) => q.name);
}

// ---- 引擎依赖：把状态机的指令接到真实音频与定时器上 ----
const deps = {
  loadMain(name: string, cacheBust: boolean, token: number) {
    mainToken = token;
    mainAudio.oncanplay = () => {
      if (token === mainToken) engine.audioReady(token);
    };
    mainAudio.onerror = () => {
      if (token === mainToken) engine.audioLoadFailed(mediaErrorText(mainAudio.error), token);
    };
    // 事件处理里固定本次令牌：刷新/换题后旧音频的迟到事件不会串到新题
    mainAudio.onended = () => {
      if (token === mainToken) engine.mainEnded(token);
    };
    mainAudio.src = audioUrl(name, cacheBust);
    mainAudio.load();
  },
  playMainFromStart(token: number) {
    if (token !== mainToken) return; // 旧载入的播放指令作废
    mainAudio.currentTime = 0;
    mainAudio.play().catch(() => {
      if (token === mainToken) engine.playBlocked(token);
    });
  },
  pauseMain() {
    mainAudio.pause();
  },
  playInsert(name: string, token: number) {
    insertToken = token;
    insertAudio.onerror = () => {
      if (token === insertToken) engine.insertFailed(token);
    };
    insertAudio.onended = () => {
      if (token === insertToken) engine.insertEnded(token);
    };
    insertAudio.src = audioUrl(name, true); // 插播也绕过缓存，换过文件立刻生效
    insertAudio.currentTime = 0;
    insertAudio.play().catch(() => {
      if (token === insertToken) engine.insertFailed(token);
    });
  },
  stopInsert() {
    insertAudio.pause();
    insertAudio.removeAttribute('src');
    insertAudio.load();
  },
  setTimeout: (fn: () => void, ms: number) => window.setTimeout(fn, ms),
  clearTimeout: (h: unknown) => window.clearTimeout(h as number),
  now: () => performance.now(),
  onChange: () => render(),
};

// ended/error 处理器在 loadMain / playInsert 里按代际挂载，见上方 deps。

// ---- 界面渲染 ----

function questionNumber(name: string | null): string {
  if (engine.questions.length === 0) return '—';
  const i = name == null ? -1 : engine.questions.indexOf(name);
  return i >= 0 ? `第 ${i + 1} / ${engine.questions.length} 题` : '本题（已从列表移走）';
}

function stateLabel(st: EngineState): string {
  switch (st.kind) {
    case 'loading':
      return '录音载入中…';
    case 'ready':
      return '就绪，等待点播';
    case 'playing':
      return `正在播放：第 ${st.pass} 遍 / 共 2 遍`;
    case 'gap':
      return `留白中，剩余 ${(engine.gapRemainingMs / 1000).toFixed(1)} 秒`;
    case 'inserting':
      return '插播中，本题暂停';
    case 'error':
      return `本题录音打不开：${st.message}`;
    case 'done':
      return '全部题目已出完';
  }
}

function currentWhere(): string {
  const name = engine.currentName;
  if (name == null) return '';
  const i = engine.questions.indexOf(name);
  return i >= 0 ? `第 ${i + 1} 题（${name}）` : `原录音（${name}）`;
}

function resumeText(r: ResumePoint | null): string {
  const where = currentWhere();
  switch (r?.kind) {
    case 'ready':
      return `结束后回到${where}待播`;
    case 'replayPass':
      return `结束后接回${where}：第 ${r.pass} 遍从头重播`;
    case 'gap':
      return `结束后接回${where}：补完留白（剩 ${(r.remainingMs / 1000).toFixed(1)} 秒）`;
    case 'error':
      return `结束后回到${where}（录音仍待修复）`;
    case 'done':
      return '结束后回到全部出完';
    default:
      return '';
  }
}

function renderStatus(): void {
  const st = engine.state;
  els.status.textContent = stateLabel(st);
  els.status.dataset.state = st.kind;
  if (st.kind === 'inserting') {
    els.bannerResume.textContent = resumeText(engine.resume);
  }
}

function rowStatusLabel(isCurrent: boolean, asked: boolean, st: EngineState): string {
  if (isCurrent) {
    switch (st.kind) {
      case 'loading':
        return '当前 · 载入中';
      case 'ready':
        return '当前 · 待播';
      case 'playing':
        return '当前 · 播音中';
      case 'gap':
        return '当前 · 留白中';
      case 'inserting':
        return '当前 · 暂停中';
      case 'error':
        return '当前 · 打不开';
      case 'done':
        break;
    }
  }
  return asked ? '已出' : '待出';
}

function renderList(): void {
  const st = engine.state;
  els.empty.hidden = engine.questions.length > 0;
  els.list.innerHTML = '';
  engine.questions.forEach((name, i) => {
    const isCurrent = name === engine.currentName && st.kind !== 'done';
    const isInsertingThis = st.kind === 'inserting' && st.insertName === name;
    const asked = engine.asked.has(name);

    const tr = document.createElement('tr');
    if (isCurrent) tr.classList.add('current');
    if (isInsertingThis) tr.classList.add('inserting');

    const no = document.createElement('td');
    no.textContent = String(i + 1);
    const file = document.createElement('td');
    file.textContent = name;

    const status = document.createElement('td');
    const pill = document.createElement('span');
    pill.className = 'status-pill';
    if (isInsertingThis) {
      pill.textContent = '插播中';
      pill.classList.add('inserting');
    } else {
      pill.textContent = rowStatusLabel(isCurrent, asked, st);
      if (isCurrent && st.kind === 'error') pill.classList.add('error');
      else if (isCurrent) pill.classList.add('current');
      else if (asked) pill.classList.add('asked');
    }
    status.appendChild(pill);

    const action = document.createElement('td');
    if (asked) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.insert = name; // 按文件名插播：刷新后仍指向同一份录音
      btn.textContent =
        st.kind === 'inserting' ? (isInsertingThis ? '重播此题' : '切换到此题') : '插播一遍';
      btn.disabled = st.kind === 'loading' || st.kind === 'done';
      action.appendChild(btn);
    }

    tr.append(no, file, status, action);
    els.list.appendChild(tr);
  });
}

function render(): void {
  const st = engine.state;
  const total = engine.questions.length;

  if (st.kind === 'done') {
    els.title.textContent = `全部 ${total} 题已出完`;
  } else if (engine.currentName == null) {
    els.title.textContent = '没有题目';
  } else {
    els.title.textContent = `${questionNumber(engine.currentName)} — ${engine.currentName}`;
  }
  renderStatus();

  els.play.hidden = !(st.kind === 'ready' || st.kind === 'loading');
  els.play.textContent = st.kind === 'loading' ? '载入中…（点击后载好即播）' : '▶ 播放本题';
  els.retry.hidden = st.kind !== 'error';

  if (st.kind === 'error') {
    els.notice.hidden = false;
    els.notice.className = 'notice error';
    els.notice.textContent = engine.questions.includes(engine.currentName ?? '')
      ? '已停在本题。请到 audio/ 目录换好该文件（文件名不变），再点「重试本题」。'
      : '本题录音已从列表移走，无法继续。把同名文件放回 audio/ 目录后点「重试本题」。';
  } else if (engine.notice) {
    els.notice.hidden = false;
    els.notice.className = 'notice';
    els.notice.textContent = engine.notice;
  } else {
    els.notice.hidden = true;
  }

  if (st.kind === 'inserting') {
    const i = engine.questions.indexOf(st.insertName);
    els.banner.hidden = false;
    els.bannerName.textContent =
      i >= 0 ? `第 ${i + 1} 题（${st.insertName}）` : `原插播录音（${st.insertName}）`;
    els.bannerResume.textContent = resumeText(engine.resume);
  } else {
    els.banner.hidden = true;
  }

  renderList();
}

// ---- 事件绑定与启动 ----

function bindEvents(): void {
  els.play.addEventListener('click', () => engine.pressPlay());
  els.retry.addEventListener('click', () => engine.retry());
  els.refresh.addEventListener('click', async () => {
    try {
      engine.refreshList(await fetchQuestions());
    } catch {
      engine.notice = '题目列表获取失败，请确认服务正常。';
      render();
    }
  });
  els.gapSeconds.addEventListener('change', () => {
    const v = Number(els.gapSeconds.value);
    if (Number.isFinite(v) && v >= 0) {
      engine.setGapSeconds(v);
      localStorage.setItem('gapSeconds', String(v));
    }
  });
  els.list.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-insert]');
    if (!btn || btn.disabled) return;
    engine.pressInsert(btn.dataset.insert ?? '');
  });
}

async function init(): Promise<void> {
  const savedGap = Number(localStorage.getItem('gapSeconds') ?? '3');
  const gap = Number.isFinite(savedGap) && savedGap >= 0 ? savedGap : 3;
  els.gapSeconds.value = String(gap);

  engine = new Engine(deps, [], gap);
  bindEvents();
  render();

  try {
    engine.refreshList(await fetchQuestions());
  } catch {
    engine.notice = '题目列表获取失败，请确认服务已启动。';
    render();
  }

  // 留白倒计时与插播横幅的秒数显示
  window.setInterval(() => {
    const kind = engine.state.kind;
    if (kind === 'gap' || kind === 'inserting') renderStatus();
  }, 100);
}

void init();
