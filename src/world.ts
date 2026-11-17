import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Logger, ToolDef, ToolOutcome, World, WorldHost } from 'cortico/core/types.ts';
import puppeteer, { type Browser, type CDPSession, type Page } from 'puppeteer-core';
import { applySteps, renderBoard, type Step } from './board.ts';
import { advise, boardVerdict, lessonsFromSteps, positionFromSteps, positionKey, reviewMoves, stepsPlayable, type Lesson } from './engine.ts';
import type { XiangqiConfig } from './config.ts';
import { XIANGQI_TOOL_DECLS } from './tools.ts';

const PET_PORT = 7797;
const FILE_X = [58, 147, 235, 324, 412, 501, 589, 678, 766];
const RANK_Y = [54, 134, 213, 293, 372, 452, 531, 611, 690, 770];

interface PageState {
  turn: string;
  level: string;
  steps: Step[];
  over: boolean;
  outcome: '' | '胜' | '负' | '平' | '结束';
  waitingStart: boolean;
}

interface RecordedGame {
  id: string;
  t: string;
  seat: '红' | '黑';
  outcome: string;
  codes: string[];
  mismatch: string;
}

interface LogRow {
  t?: string;
  event?: string;
  code?: string;
  codes?: number;
  side?: string;
  outcome?: string;
  count?: number;
}

function browserPath(configured: string): string {
  const given = configured.trim();
  if (given && existsSync(given)) return given;
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error('没有找到 Edge 或 Chrome，打不开象棋网页。');
  return found;
}

function usefulLesson(lesson: string): string {
  const text = lesson.replace(/[。！]/g, '').trim();
  if (!text || text === '无' || text.startsWith('无')) return '';
  if (/不必过度反应|暂无实质|只是调整|只是占位|虚张声势|不必急|需先|暂缓|护住|化解|避让|盯着|压向我/.test(text)) return '';
  return text.slice(0, 40);
}

function parseDecision(content: string): { thought: string; lesson: string; from: { x: number; y: number }; to: { x: number; y: number } } | null {
  const lesson = usefulLesson(content.match(/反思[:：]\s*([^\n]+)/)?.[1]?.trim() ?? '');
  const thought = (content.match(/想法[:：]\s*([^\n]+)/)?.[1]?.trim() ?? '').slice(0, 40);
  const after = content.split(/走[:：]/).pop() ?? '';
  const pairs = [...after.matchAll(/(\d+)\s*[,，]\s*(\d+)/g)];
  if (pairs.length < 2) return null;
  const from = parseSquare(`${pairs[pairs.length - 2][1]},${pairs[pairs.length - 2][2]}`);
  const to = parseSquare(`${pairs[pairs.length - 1][1]},${pairs[pairs.length - 1][2]}`);
  if (!from || !to || (from.x === to.x && from.y === to.y)) return null;
  return { thought, lesson, from, to };
}

function plain(text: string): string {
  const tail = text.includes('】：') ? text.split('】：').pop() ?? text : text;
  return tail.replace(/#[0-9]+\s*/g, '').replace(/\s+/g, '');
}

function isContinue(text: string): boolean {
  const body = plain(text).replace(/[啊呀吧呢哦哇嘛，。！？,.!～~]/g, '');
  return ['继续', '继续下', '接着下', '接着走', '再走', '往下走', '继续下啊'].includes(body);
}

function isYield(text: string): boolean {
  return /我来下|让我下|我自己下|换我下|我想下|我要下|我来走|给我下|让我来|我来玩/.test(plain(text));
}

function isTake(text: string): boolean {
  return /你来下|你来走|帮我下|你接手|帮我接手|你接着|不想下了|你帮我|交给你|帮我走/.test(plain(text));
}

function parseSquare(raw: string): { x: number; y: number } | null {
  const match = raw.trim().match(/^(\d+)\s*[,，]\s*(\d+)$/);
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  if (x < 1 || x > 9 || y < 1 || y > 10) return null;
  return { x, y };
}

function readLessons(file: string): string[] {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\n+/).map((line) => usefulLesson(line)).filter(Boolean).slice(-24);
}

function writeLessons(file: string, lines: string[]): void {
  if (!file) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.slice(-24).join('\n') + (lines.length ? '\n' : ''), 'utf8');
}

function resultText(state: PageState, mine: '红' | '黑'): string {
  const fromBoard = boardVerdict(state.steps, mine);
  const outcome = fromBoard || (state.outcome === '胜' || state.outcome === '负' || state.outcome === '平' ? state.outcome : '');
  if (outcome === '胜') return '嘿嘿 这盘我赢了(￣▽￣)';
  if (outcome === '负') return '呜 这盘我输了(´･ω･`)';
  if (outcome === '平') return '这盘和了';
  return '下完了 我还没看清输赢';
}

function describe(state: PageState, mine: '红' | '黑' = '红', rival = ''): string {
  const who = rival ? `${rival} ` : '';
  if (state.over) return `${who}${resultText(state, mine)}`;
  const board = renderBoard(applySteps(state.steps));
  const last = state.steps[state.steps.length - 1];
  const lastLine = last ? `上一手：${last.side}${last.piece} (${last.fromX},${last.fromY})→(${last.toX},${last.toY})。` : '';
  return `${who}${lastLine}轮到${state.turn || '未知'}。\n${board}`;
}

export class XiangqiWorld implements World {
  readonly id = 'xiangqi-web';
  private readonly cfg: XiangqiConfig;
  private log: Logger | null = null;
  private host: WorldHost | null = null;
  private browser: Browser | null = null;
  private page: Page | null = null;
  private playing = false;
  private stopPlay = false;
  private seenCursor = 0;
  private side: '红方' | '黑方' = '红方';
  /** 这盘房间链接是发给本人的。进来的游客就是本人。 */
  private rival = '';
  /** 发房间链接 / 终局输赢回执的目标会话标识，形如 group:… / private:… */
  private inviteConv = '';
  private notes: string[] = [];
  private lastSpoken = '';
  private reported = false;
  private speakUntil = 0;
  private yielded = false;
  private blocked: string[] = [];
  private played: string[] = [];
  private landed: Step[] = [];
  private flipped = false;
  private useRoom = false;
  private roomMoves: string[] = [];
  private roomSide: '' | '红方' | '黑方' = '';
  private sawSetup = false;
  private badCount = -1;
  private socket: CDPSession | null = null;
  private socketPage: Page | null = null;
  private readonly dataDir: string;

  constructor(cfg: XiangqiConfig, dataDir: string) {
    this.cfg = cfg;
    this.dataDir = dataDir;
  }

  private lessonsPath(): string {
    const configured = this.cfg.lessonsFile.trim();
    return configured || join(this.dataDir, 'xiangqi-lessons.txt');
  }

  envPromptVars(): Record<string, string> | null {
    return {
      how: '创建房间由 xiangqi_start 自己打开邀请页、填密码并提交，不要问能不能动鼠标，不要点「对战」。链接用纯文本发到目标会话，不要念出来，不要只在气泡里说。只发一个会话，不要再补发一份。链接发给谁，进来的就是谁；发给本人的，游客名字就是本人。发到群里拉别人的，进来的是那个人。对局一结束，输赢回执发到当初发链接的同一个群或私聊，话题收尾不挡。象棋用工具自己的窗口，不接日常 Chrome。对局开了程序自己走。不要用鼠标点棋盘。他说自己下才停手。要复盘就用 xiangqi_review 读记下的整盘棋谱，窗口断了也能复盘，不要说看不到。以前的对局可以按时间、执红执黑、输赢或着法找，用 xiangqi_review 的 query。每盘结束会记下吃亏的局面，同样局面避开那一步。',
    };
  }

  tools(): ToolDef[] {
    const handlers: Record<string, ToolDef['handler']> = {
      xiangqi_start: (args) => this.guard(() => this.startGame(args)),
      xiangqi_look: () => this.guard(() => this.look()),
      xiangqi_move: (args) => this.guard(() => this.move(args)),
      xiangqi_review: (args) => this.guard(async () => this.review(args && typeof args.query === 'string' ? args.query : '')),
    };
    return XIANGQI_TOOL_DECLS.map((decl) => ({ ...decl, interruptible: true, handler: handlers[decl.name] ?? (async () => '没有这个工具。') }));
  }

  private async guard(run: () => Promise<string | ToolOutcome>): Promise<string | ToolOutcome> {
    try {
      return await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : '失败';
      if (/interrupt/i.test(message)) return '对方发消息了，先回，棋先停一下。';
      this.log?.error('象棋工具失败', { err: error instanceof Error ? error.stack ?? message : message });
      return `没接上：${message}`;
    }
  }

  async start(host: WorldHost): Promise<void> {
    this.log = host.log;
    this.host = host;
    this.watching = true;
    this.disableUserDebugging();
    this.seedLog();
    try {
      const added = this.archiveLogged();
      this.log?.info('旧对局已收入笔记', { added });
    } catch (error) {
      this.log?.error('旧对局没能收入笔记', { err: error instanceof Error ? error.message : '失败' });
    }
    void this.watchLoop();
  }

  async stop(): Promise<void> {
    this.watching = false;
    this.stopPlay = true;
    const browser = this.browser;
    this.browser = null;
    this.page = null;
    browser?.disconnect();
  }

  private async watchLoop(): Promise<void> {
    while (this.watching) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (!this.watching || this.playing || this.yielded) continue;
      try {
        await this.autoPlay();
      } catch (error) {
        this.log?.info('象棋自动接手跳过', { err: error instanceof Error ? error.message : '失败' });
      }
    }
  }

  private async autoPlay(): Promise<void> {
    if (!this.browser?.connected) {
      this.browser = await this.connectPort(9333);
      if (!this.browser) return;
    }
    await this.focusOpenChess();
    const page = this.page;
    if (!page || page.isClosed()) return;
    const url = this.liveUrl(page);
    if (!url.includes('/game/personal/') && !url.includes('/game/single/')) return;
    await this.confirmMatch();
    const state = await this.readState();
    if (this.playing || this.yielded) return;
    if (state.over) {
      this.landed = [];
      return;
    }
    if (state.waitingStart) return;
    if (state.turn !== '红方' && state.turn !== '黑方') return;
    this.blocked = [];
    this.played = [];
    this.flipped = await this.senseFlip(state.steps);
    this.reported = false;
    this.seenCursor = this.host?.store.latestCursor() ?? 0;
    this.stopPlay = false;
    this.playing = true;
    this.log?.info('对局已开，自己接上走');
    void this.playLoop();
  }

  private async releasePlay(): Promise<void> {
    if (!this.playing) return;
    this.stopPlay = true;
    const deadline = Date.now() + 2500;
    while (this.playing && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    this.playing = false;
    this.stopPlay = false;
  }

  private async openCreateRoom(): Promise<boolean> {
    const page = this.page;
    if (!page) return false;
    this.roomMoves = [];
    this.roomSide = '';
    this.sawSetup = false;
    this.badCount = -1;
    await this.armMoveLog(page);
    if (!page.url().includes('/game/invite/')) {
      await page.goto('https://chess.z3web.cn/game/invite/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    }
    await page.evaluate(`(async () => {
      const clean = (node) => ((node.innerText || node.textContent || '')).replace(/\\s+/g, '');
      const input = [...document.querySelectorAll('input')].find((node) => (node.placeholder || '').includes('密码')) || document.querySelector('input');
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, '2024');
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '2024' }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      const create = [...document.querySelectorAll('button')].find((node) => clean(node) === '创建房间');
      if (create) create.click();
    })()`);
    await page.waitForFunction(`location.pathname.includes('/game/personal/')`, { timeout: 15000 }).catch(() => undefined);
    const created = page.url().includes('/game/personal/');
    await this.attachSocket(page, true);
    this.trace('创建房间', { created });
    return created;
  }

  private async startGame(args: Record<string, unknown>): Promise<string> {
    await this.releasePlay();
    await this.ensurePage();
    await this.focusOpenChess();
    const page = this.page;
    if (!page) return '浏览器没有打开。';
    if (!this.liveUrl(page).includes('/game/personal/') && !this.liveUrl(page).includes('/game/single/')) {
      const created = await this.openCreateRoom();
      if (!created) return '创建没有跳进房间。不要用鼠标，也不要去点日常浏览器。再调一次 xiangqi_start 即可。';
    }
    await this.dismissInvite();
    const current = await this.readState();
    const inProgress = !current.waitingStart && !current.over && (current.turn === '红方' || current.turn === '黑方');
    if (this.yielded && inProgress) return '使用者要自己下这盘。别开新页面，也别接手，等说你来下。';
    const asked = typeof args.level === 'string' ? args.level : '';
    const level = asked.includes('高') ? '高级' : asked.includes('中') ? '中级' : /初|简|易/.test(asked) ? '初级' : '';
    const sideText = typeof args.side === 'string' ? args.side : '';
    const wanted = sideText.includes('黑') ? '黑方' : sideText.includes('红') ? '红方' : '';
    await this.sitIfRedTaken();
    const seat = await this.readSeat();
    const side = inProgress ? (seat || this.side || '红方') : (this.side === '黑方' ? '黑方' : (wanted || seat || '红方'));
    this.side = side;
    this.yielded = false;
    this.reported = false;
    this.speakUntil = 0;
    this.blocked = [];
    this.played = [];
    this.seenCursor = this.host?.store.latestCursor() ?? 0;
    const room = this.liveUrl(page).includes('/game/personal/');
    this.inviteConv = this.normalizeConv(typeof args.to === 'string' ? args.to : '') || this.readInviteConv() || this.inviteConv;
    if (this.inviteConv) this.writeInviteConv(this.inviteConv);
    this.rival = room ? '这盘链接发给谁，进来的就是谁。发给本人私聊的，游客名字就是本人。发到群里拉别人的，进来的是那个人，不要再补发一份。' : '';
    if (!inProgress && room) {
      await this.confirmMatch();
      const seated = await this.readSeat();
      if (seated) this.side = seated;
    } else if (!inProgress) {
      this.notes = [];
      await this.dismissInstallPrompt();
      await page.evaluate(`(() => {
        const click = (label) => {
          const nodes = [...document.querySelectorAll("button,label,span")].filter((node) => (node.textContent || "").replace(/\\s+/g, "").includes(label));
          nodes.sort((a, b) => (a.textContent || "").length - (b.textContent || "").length);
          if (nodes[0]) nodes[0].click();
        };
        click(${JSON.stringify(side)});
        const level = ${JSON.stringify(level)};
        if (level) click(level);
        click(${JSON.stringify(current.waitingStart ? '开始游戏' : '重新开始')});
      })()`);
      await this.waitForTurn(side, 20000).catch(() => undefined);
    }
    this.flipped = await this.senseFlip((await this.readState()).steps);
    this.stopPlay = false;
    this.playing = true;
    this.trace('接手', { side: this.side, room, inProgress });
    void this.playLoop();
    const playingNow = await this.readState();
    const levelName = playingNow.level || level || '页面上选好的级别';
    const resumed = inProgress ? '接着已经打开的这盘下，没有新开页面。' : '在已经打开的页面上开了一盘。';
    const link = this.liveUrl(page).includes('roomId=') ? this.liveUrl(page) : '';
    const target = this.inviteConv;
    const invite = link
      ? target
        ? `把这个链接发到 ${target}（纯文本，不要念出来）。只发这一个会话，不要再补发一份：${link}`
        : `这个链接是给对手进房间用的，用纯文本发出去，不要念出来，只发一次：${link}`
      : '不要用鼠标。';
    const who = this.rival ? '链接发给谁，进来的就是谁。终局输赢也回这个会话。' : '';
    return `${resumed}级别是${levelName}，你执${this.side === '红方' ? '红' : '黑'}。${who}${invite} 发完就停，棋由程序自己走。`;
  }

  private review(query = ''): string {
    this.archiveLogged();
    const games = this.recordedGames();
    if (!games.length) return '还没有记下完整的一盘。';
    const q = query.trim();
    if (!q) {
      const last = games[games.length - 1];
      return this.fullReview(last, games.length);
    }
    const ranked = games
      .map((game) => ({ game, score: this.noteScore(this.storedNote(game), q) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    if (!ranked.length) {
      const list = games.map((game) => this.gameLine(game)).join('\n');
      return `没有哪盘的记录里直接写着这些字。已经记下的有：\n${list}`;
    }
    const top = ranked[0];
    if (ranked.length === 1 && top) return this.fullReview(top.game, games.length);
    return `${ranked.map((item) => this.gameLine(item.game)).join('\n')}\n要看其中一盘的整盘着法，query 里带上那盘的时间。`;
  }

  private fullReview(game: RecordedGame | undefined, total: number): string {
    if (!game) return '还没有记下完整的一盘。';
    const learned = lessonsFromSteps(this.codesToSteps(game.codes), game.seat);
    const learnedText = learned.length
      ? `这盘有 ${learned.length} 手吃亏的着法已经记下，同样的局面会避开：\n${learned.map((item) => item.note).join('\n')}`
      : '这盘没有净少两子以上的着法。';
    return `笔记里有 ${total} 盘。这一盘 ${game.t} 你执${game.seat}，结果记的是${this.outcomeName(game.outcome)}。${game.mismatch}\n${reviewMoves(game.codes)}\n${learnedText}\n旧对局可以给 xiangqi_review 带上 query。不要看窗口。`;
  }

  private archiveLogged(): number {
    let added = 0;
    for (const game of this.recordedGames()) added += this.keep(game, false);
    return added;
  }

  private keep(game: RecordedGame, force: boolean): number {
    const learned = lessonsFromSteps(this.codesToSteps(game.codes), game.seat);
    const path = this.notePath(game);
    if (force || !existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, this.noteBody(game, learned), 'utf8');
    }
    return this.absorb(learned);
  }

  private gameFrom(state: PageState): RecordedGame | null {
    const codes = this.roomMoves.length ? this.roomMoves.slice() : this.stepsToCodes(state.steps);
    if (!codes.length) return null;
    const outcome = state.outcome === '胜' || state.outcome === '负' || state.outcome === '平' ? state.outcome : '';
    return {
      id: this.gameId(codes),
      t: new Date().toISOString(),
      seat: this.mine(),
      outcome,
      codes,
      mismatch: this.badCount > 0 ? `第 ${this.badCount} 手记下之后当时判成棋谱对不上，程序停手。` : '',
    };
  }

  private recordedGames(): RecordedGame[] {
    const file = this.playLog();
    if (!existsSync(file)) return [];
    const rows: LogRow[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        rows.push(JSON.parse(trimmed) as LogRow);
      } catch { /* 坏行跳过 */ }
    }
    const starts: number[] = [];
    rows.forEach((row, index) => {
      if (row.event === '着法' && Number(row.codes) === 1 && typeof row.code === 'string') starts.push(index);
    });
    const games: RecordedGame[] = [];
    for (let n = 0; n < starts.length; n++) {
      const start = starts[n] ?? 0;
      const limit = n + 1 < starts.length ? (starts[n + 1] ?? rows.length) - 1 : rows.length - 1;
      const codes: string[] = [];
      let outcome = '';
      let mismatch = '';
      const opened = rows[start];
      for (let i = start; i <= limit; i++) {
        const row = rows[i];
        if (!row) continue;
        if (row.event === '着法' && Number(row.codes) === codes.length + 1 && typeof row.code === 'string') codes.push(row.code);
        if (row.event === '结束' && !outcome) outcome = String(row.outcome ?? '');
        if (row.event === '棋谱对不上' && !mismatch) mismatch = `第 ${String(row.count ?? '')} 手记下之后当时判成棋谱对不上，程序停手。`;
      }
      if (!codes.length) continue;
      let seat: '红' | '黑' = '红';
      for (let i = start; i >= 0 && rows[i]?.event !== '结束'; i--) {
        const row = rows[i];
        if (!row) continue;
        if ((row.event === '座位' || row.event === '接手') && (row.side === '红方' || row.side === '黑方')) {
          seat = row.side === '黑方' ? '黑' : '红';
          break;
        }
      }
      games.push({
        id: this.gameId(codes),
        t: String(opened?.t ?? ''),
        seat,
        outcome,
        codes,
        mismatch,
      });
    }
    return games;
  }

  private avoidMoves(steps: readonly Step[], side: '红' | '黑'): Set<string> {
    const here = positionKey(positionFromSteps(steps));
    const out = new Set<string>();
    for (const row of this.bookRows()) {
      if (row.side === side && row.key === here) out.add(`${row.fromX},${row.fromY}-${row.toX},${row.toY}`);
    }
    return out;
  }

  private bookRows(): Lesson[] {
    const file = this.bookPath();
    if (!existsSync(file)) return [];
    const rows: Lesson[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed) as Lesson;
        if ((row.side !== '红' && row.side !== '黑') || !row.key) continue;
        rows.push(row);
      } catch { /* 坏行跳过 */ }
    }
    return rows;
  }

  private absorb(lessons: readonly Lesson[]): number {
    const book = this.bookRows();
    let added = 0;
    for (const lesson of lessons) {
      const at = book.findIndex((row) => (
        row.key === lesson.key && row.side === lesson.side
        && row.fromX === lesson.fromX && row.fromY === lesson.fromY
        && row.toX === lesson.toX && row.toY === lesson.toY
      ));
      if (at >= 0) {
        const prev = book[at];
        if (prev && lesson.drop > prev.drop) book[at] = lesson;
        continue;
      }
      book.push(lesson);
      added += 1;
    }
    const kept = book.slice(-80);
    const file = this.bookPath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, kept.map((row) => JSON.stringify(row)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
    return added;
  }

  private noteBody(game: RecordedGame, learned: readonly Lesson[]): string {
    const loss = learned.length
      ? `吃亏的着法 ${learned.map((item) => item.note).join('；')}`
      : '这盘没有净少两子以上的着法';
    return [
      `象棋对局 ${game.t} 执${game.seat} ${game.codes.length}手 结果${this.outcomeName(game.outcome)}`,
      game.mismatch,
      loss,
      reviewMoves(game.codes),
    ].filter(Boolean).join('\n') + '\n';
  }

  private storedNote(game: RecordedGame): string {
    const path = this.notePath(game);
    if (existsSync(path)) return readFileSync(path, 'utf8');
    return this.noteBody(game, lessonsFromSteps(this.codesToSteps(game.codes), game.seat));
  }

  private gameLine(game: RecordedGame): string {
    return `象棋对局 ${game.t} 执${game.seat} ${game.codes.length}手 结果${this.outcomeName(game.outcome)}`;
  }

  private outcomeName(outcome: string): string {
    return outcome === '胜' || outcome === '负' || outcome === '平' ? outcome : '没单独记下输赢';
  }

  private noteScore(text: string, query: string): number {
    const q = query.replace(/\s+/g, '');
    if (q.length < 2) return 0;
    if (text.includes(q)) return q.length;
    const parts = query.trim().split(/\s+/).filter((part) => part.length >= 2);
    return parts.reduce((sum, part) => sum + (text.includes(part) ? part.length : 0), 0);
  }

  private stepsToCodes(steps: readonly Step[]): string[] {
    return steps.map((step) => `${step.fromX - 1}${step.fromY - 1}${step.toX - 1}${step.toY - 1}`);
  }

  private gameId(codes: readonly string[]): string {
    let hash = 2166136261;
    const body = codes.join(' ');
    for (let i = 0; i < body.length; i++) hash = Math.imul(hash ^ body.charCodeAt(i), 16777619);
    return `g${(hash >>> 0).toString(16)}`;
  }

  private notesDir(): string {
    return join(this.dataDir, '..', 'workspace', 'log', 'xiangqi');
  }

  private notePath(game: RecordedGame): string {
    return join(this.notesDir(), `${game.id}.md`);
  }

  private bookPath(): string {
    return join(this.dataDir, 'xiangqi-book.jsonl');
  }

  private async look(): Promise<string | ToolOutcome> {
    if (this.playing) return '正在下，只看棋盘。结束这一轮，不要翻聊天记录。';
    try {
      if (!this.page || !this.liveUrl(this.page).includes('chess.z3web.cn')) return this.review();
      const state = await this.readState();
      const text = describe(state, this.mine(), this.rival);
      if (!state.over) return text;
      return this.withShot(text);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/detached|closed|Target/i.test(message)) return this.review();
      throw error;
    }
  }

  private async move(): Promise<string> {
    await this.releasePlay();
    this.yielded = false;
    await this.ensurePage();
    await this.focusOpenChess();
    await this.preferPlayedPage();
    const page = this.page;
    if (!page) return '还没有打开的象棋页面。';
    if (!this.liveUrl(page).includes('chess.z3web.cn')) return '打开的页面不是象棋。要新开一盘再用 xiangqi_start。';
    await this.dismissInvite();
    if ((await this.readState()).waitingStart && !this.liveUrl(page).includes('/game/personal/')) {
      return '当前这页还停在开始。进了对局再用，不要另建房间，也不要用鼠标点棋盘。';
    }
    await this.confirmMatch();
    const state = await this.readState();
    if (state.over) return resultText(state, this.mine());
    if (state.turn !== '红方' && state.turn !== '黑方') return '这一页还没进入对局。进去之后再调用，不要另建房间。';
    await this.sitIfRedTaken();
    const seat = await this.readSeat();
    if (seat) this.side = seat;
    this.blocked = [];
    this.played = [];
    this.flipped = await this.senseFlip(state.steps);
    this.reported = false;
    this.seenCursor = this.host?.store.latestCursor() ?? 0;
    this.stopPlay = false;
    this.playing = true;
    void this.playLoop();
    return '从已经打开的这盘接手。不要新开页面。结束这一轮，不要再调用工具。';
  }

  private async playLoop(): Promise<void> {
    let misses = 0;
    let blanks = 0;
    let rejected = '';
    try {
      if (this.page) await this.attachSocket(this.page);
      this.trace('开始走', { side: this.side, codes: this.roomMoves.length });
      for (let n = 0; n < 160 && !this.stopPlay; n++) {
        await this.focusOpenChess();
        await this.confirmMatch();
        const seatNow = await this.readSeat();
        if (seatNow) this.side = seatNow;
        const room = await this.readRoom();
        const state = await this.readState();
        this.useRoom = room.live && room.playable;
        if (room.side) this.side = room.side;
        if (room.live && room.playable) state.steps = room.steps;
        if (state.over) {
          await this.finish(state);
          return;
        }
        if (room.count > 0 && !room.playable && room.count !== this.badCount) {
          this.badCount = room.count;
          this.trace('棋谱对不上', { count: room.count, tail: this.roomMoves.slice(-8).join(' ') });
        }
        if (room.count > 0 && !room.playable) {
          await this.pause(400);
          continue;
        }
        if (this.ownerSpoke()) return;
        if (state.turn !== this.side) {
          await this.pause(500);
          continue;
        }
        const decision = this.think(state, rejected);
        const latest = await this.readState();
        if (latest.over) {
          await this.finish(latest);
          return;
        }
        if (!decision) {
          blanks += 1;
          if (blanks >= 6) {
            await this.bubble('这步一直没想出来，先停一下');
            return;
          }
          await this.pause(1000);
          continue;
        }
        blanks = 0;
        this.remember(decision.lesson);
        if (!await this.pause(200)) return;
        this.trace('走', {
          side: this.side,
          turn: state.turn,
          steps: state.steps.length,
          from: `${decision.from.x},${decision.from.y}`,
          to: `${decision.to.x},${decision.to.y}`,
        });
        const landed = await this.attemptMove(decision.from, decision.to);
        this.trace(landed ? '落下' : '没点上', {
          from: `${decision.from.x},${decision.from.y}`,
          to: `${decision.to.x},${decision.to.y}`,
          codes: this.roomMoves.length,
        });
        if (landed && decision.thought && decision.thought !== this.lastSpoken) {
          this.lastSpoken = decision.thought;
          await this.bubble(decision.thought);
        }
        const key = `${decision.from.x},${decision.from.y}-${decision.to.x},${decision.to.y}`;
        if (!landed) {
          misses += 1;
          this.blocked.push(key);
          if (this.blocked.length > 8) this.blocked.shift();
          rejected = `刚才 (${decision.from.x},${decision.from.y})→(${decision.to.x},${decision.to.y}) 没走成，换一步，不要再走这一步。`;
          if (misses === 3) await this.bubble('这步没点上，换一步');
          continue;
        }
        misses = 0;
        rejected = '';
        this.played.push(key);
        if (this.played.length > 8) this.played.shift();
        this.landed.push({
          side: this.side,
          piece: '',
          fromX: decision.from.x,
          fromY: decision.from.y,
          toX: decision.to.x,
          toY: decision.to.y,
        });
      }
    } catch (error) {
      this.log?.error('下棋中断', { err: error instanceof Error ? error.message : '失败' });
    } finally {
      this.playing = false;
      if (!this.reported && this.page) {
        const state = await this.readState();
        if (state.over) await this.finish(state);
      }
    }
  }

  private ownerSpoke(): boolean {
    const host = this.host;
    if (!host) return false;
    const latest = host.store.latestCursor();
    if (latest <= this.seenCursor) return false;
    const events = host.store.range({ fromCursor: this.seenCursor + 1, toCursor: latest });
    this.seenCursor = latest;
    for (const event of events) {
      const owner = this.cfg.ownerQq.trim();
      const fromOwner = owner.length > 0 && event.type === 'qq.message' && event.text.includes(`QQ:${owner}`);
      const atPet = event.type === 'desktop-pet.message' || event.type === 'desktop-pet.speech';
      if (!(fromOwner || atPet) || isContinue(event.text) || isTake(event.text)) continue;
      if (!isYield(event.text)) continue;
      this.yielded = true;
      this.stopPlay = true;
      void this.bubble('那你来下', true);
      return true;
    }
    return false;
  }

  private async pause(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.stopPlay || this.ownerSpoke()) return false;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return !this.stopPlay;
  }

  private onScreen(square: { x: number; y: number }): { x: number; y: number } {
    if (!this.flipped) return square;
    return { x: 10 - square.x, y: 11 - square.y };
  }

  private async senseFlip(steps: { side: string; toX: number; toY: number; fromX: number; fromY: number }[]): Promise<boolean> {
    const red = [...steps].reverse().find((step) => step.side.startsWith('红'));
    const target = red ? { x: red.toX, y: red.toY } : { x: 5, y: 10 };
    const plain = await this.redPixels(target.x, target.y, false);
    const turned = await this.redPixels(target.x, target.y, true);
    return turned > plain;
  }

  private async redPixels(file: number, rank: number, flip: boolean): Promise<number> {
    const page = this.page;
    if (!page) return 0;
    const screen = flip ? { x: 10 - file, y: 11 - rank } : { x: file, y: rank };
    const count = await page.evaluate(`((file, rank) => {
      const canvas = [...document.querySelectorAll('canvas')].filter((node) => node.getBoundingClientRect().width > 80).sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
      if (!canvas) return 0;
      const ctx = canvas.getContext('2d');
      if (!ctx) return 0;
      const w = canvas.width, h = canvas.height;
      const img = ctx.getImageData(0, 0, w, h).data;
      const lum = (x, y) => { const i = (y * w + x) * 4; return (img[i] + img[i + 1] + img[i + 2]) / 3; };
      const scan = (horizontal) => {
        const hits = [];
        const limit = horizontal ? h : w;
        const other = horizontal ? w : h;
        for (let i = 0; i < limit; i++) {
          let dark = 0, n = 0;
          for (let j = 0; j < other; j += 4) { n++; if ((horizontal ? lum(j, i) : lum(i, j)) < 140) dark++; }
          if (dark > n * 0.35) hits.push(i);
        }
        const groups = [];
        for (const p of hits) {
          const last = groups[groups.length - 1];
          if (!last || p - last[last.length - 1] > 6) groups.push([p]);
          else last.push(p);
        }
        return groups.map((g) => g[Math.floor(g.length / 2)]);
      };
      const rows = scan(true), cols = scan(false);
      const x = cols[file - 1], y = rows[rank - 1];
      if (x === undefined || y === undefined) return 0;
      const box = ctx.getImageData(Math.max(0, x - 16), Math.max(0, y - 16), 32, 32).data;
      let n = 0;
      for (let i = 0; i < box.length; i += 4) if (box[i] > 140 && box[i] > box[i + 1] + 40 && box[i + 2] < 90) n++;
      return n;
    })(${screen.x}, ${screen.y})`);
    return typeof count === 'number' ? count : 0;
  }

  private async readSeat(): Promise<'红方' | '黑方' | ''> {
    const page = this.page;
    if (!page) return '';
    const seat = await page.evaluate(`(() => {
      const body = ((document.body && document.body.innerText) || '').replace(/\\s+/g, '');
      if (/分配到了黑方|分到黑方|执黑/.test(body)) return '黑方';
      if (/分配到了红方|分到红方|执红/.test(body)) return '红方';
      const picked = [...document.querySelectorAll('.van-radio')].find((node) => {
        const text = ((node.innerText) || '').replace(/\\s+/g, '');
        const disabled = node.getAttribute('aria-disabled') === 'true' || String(node.className).includes('disabled');
        if (text === '红方' && disabled) return false;
        return (text === '红方' || text === '黑方') && node.getAttribute('aria-checked') === 'true';
      });
      const text = ((picked && picked.innerText) || '').replace(/\\s+/g, '');
      if (text === '黑方') return '黑方';
      if (text === '红方') return '红方';
      const cards = [...document.querySelectorAll('.side-dot')].map((dot) => {
        const card = dot.parentElement;
        const rect = card ? card.getBoundingClientRect() : { top: 0 };
        const cls = String((card && card.className) || '') + ' ' + String(dot.className || '');
        const side = cls.includes('red') ? '红方' : (cls.includes('black') ? '黑方' : '');
        return { side: side, top: rect.top, cls: cls };
      }).filter((card) => card.side);
      const marked = cards.find((card) => /self|mine|own|local|is-me/.test(card.cls));
      if (marked) return marked.side;
      const lower = cards.slice().sort((a, b) => b.top - a.top)[0];
      return lower ? lower.side : '';
    })()`);
    return seat === '黑方' || seat === '红方' ? seat : '';
  }

  private mine(): '红' | '黑' {
    return this.side === '黑方' ? '黑' : '红';
  }

  private async shot(): Promise<Uint8Array | null> {
    const page = this.page;
    if (!page) return null;
    try {
      return await page.screenshot({ type: 'jpeg', quality: 50 });
    } catch {
      return null;
    }
  }

  private async withShot(text: string): Promise<string | ToolOutcome> {
    const bytes = await this.shot();
    if (!bytes) return text;
    return { text, blobs: [{ bytes, mime: 'image/jpeg', name: 'xiangqi.jpg', fallbackText: '象棋窗口' }] };
  }

  private async finish(state: PageState): Promise<void> {
    const game = this.gameFrom(state);
    this.trace('结束', { outcome: state.outcome || '结束', codes: this.roomMoves.length, tail: this.roomMoves.slice(-8).join(' ') });
    if (game) {
      try {
        const added = this.keep(game, true);
        this.log?.info('这盘已收入笔记', { id: game.id, added });
      } catch (error) {
        this.log?.error('这盘没能收入笔记', { err: error instanceof Error ? error.message : '失败' });
      }
    }
    let current = state;
    if (resultText(current, this.mine()).includes('还没看清')) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      current = await this.readState();
    }
    await this.report(current);
  }

  private chessBridgePath(): string {
    return join(this.dataDir, 'chess-qq-bridge.json');
  }

  private normalizeConv(raw: string): string {
    const t = raw.trim();
    return /^(group|private):\d+$/.test(t) ? t : '';
  }

  private readInviteConv(): string {
    try {
      if (!existsSync(this.chessBridgePath())) return '';
      const raw = JSON.parse(readFileSync(this.chessBridgePath(), 'utf8')) as { inviteTo?: string };
      return this.normalizeConv(typeof raw.inviteTo === 'string' ? raw.inviteTo : '');
    } catch {
      return '';
    }
  }

  private writeInviteConv(to: string): void {
    const conv = this.normalizeConv(to);
    if (!conv) return;
    try {
      mkdirSync(dirname(this.chessBridgePath()), { recursive: true });
      let prev: Record<string, unknown> = {};
      if (existsSync(this.chessBridgePath())) {
        try { prev = JSON.parse(readFileSync(this.chessBridgePath(), 'utf8')) as Record<string, unknown>; } catch { /* keep */ }
      }
      writeFileSync(this.chessBridgePath(), JSON.stringify({ ...prev, inviteTo: conv, inviteAt: new Date().toISOString() }), 'utf8');
    } catch (error) {
      this.log?.warn('象棋邀请会话没写上', { err: error instanceof Error ? error.message : '失败' });
    }
  }

  private queueResultForQq(text: string, to: string): void {
    const conv = this.normalizeConv(to) || this.readInviteConv();
    if (!conv || !text.trim()) return;
    try {
      mkdirSync(dirname(this.chessBridgePath()), { recursive: true });
      let prev: Record<string, unknown> = {};
      if (existsSync(this.chessBridgePath())) {
        try { prev = JSON.parse(readFileSync(this.chessBridgePath(), 'utf8')) as Record<string, unknown>; } catch { /* keep */ }
      }
      writeFileSync(this.chessBridgePath(), JSON.stringify({
        ...prev,
        inviteTo: conv,
        pendingResult: { to: conv, text: text.trim(), at: new Date().toISOString() },
      }), 'utf8');
    } catch (error) {
      this.log?.warn('象棋输赢回执没写上', { err: error instanceof Error ? error.message : '失败' });
    }
  }

  private async report(state: PageState): Promise<void> {
    if (this.reported) return;
    this.reported = true;
    const text = resultText(state, this.mine());
    const to = this.inviteConv || this.readInviteConv();
    this.queueResultForQq(text, to);
    await this.bubble(text, true);
    const bytes = await this.shot();
    const host = this.host;
    if (!host) return;
    await host.pushEvent({
      type: 'xiangqi-web.result',
      source: this.id,
      ts: new Date().toISOString(),
      text: to ? `${text}\n（请把这条结果发到 ${to}，纯文本，不要念出来；话题收尾不挡这一条）` : text,
      senderKey: this.id,
      meta: to ? { conv: to, channel: 'qq', chessResult: true } : { chessResult: true },
      blobs: bytes ? [{ bytes, mime: 'image/jpeg', name: 'xiangqi.jpg', fallbackText: '象棋结算窗口' }] : undefined,
    }, { trigger: 'flush' });
  }
  private async bubble(text: string, replace = false): Promise<void> {
    const script = text.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!script) return;
    const now = Date.now();
    if (!replace && now < this.speakUntil) return;
    for (let port = PET_PORT; port < PET_PORT + 6; port++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/say`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ script, replace }),
        });
        if (!res.ok) continue;
        const seconds = script.length / 20 + 1.6 + script.length * 0.07;
        this.speakUntil = now + seconds * 1000;
        return;
      } catch {
        continue;
      }
    }
  }

  private thinkBrief(state: PageState, rejected: string): string {
    const saved = readLessons(this.lessonsPath());
    const parts = [describe(state, this.mine(), this.rival), '用自己的话说这一步为什么这么走。子可以少，能换到更值钱的就换。'];
    if (saved.length) parts.push(`以前从对局里记下的：\n${saved.map((line) => `- ${line}`).join('\n')}`);
    if (this.notes.length) parts.push(`这一盘记下的：\n${this.notes.map((line) => `- ${line}`).join('\n')}`);
    if (rejected) parts.push(rejected);
    return parts.join('\n');
  }

  private remember(lesson: string): void {
    const text = lesson.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!text || text === '无') return;
    if (!this.notes.includes(text)) {
      this.notes.push(text);
      if (this.notes.length > 8) this.notes.shift();
    }
    const saved = readLessons(this.lessonsPath());
    if (saved.includes(text)) return;
    saved.push(text);
    writeLessons(this.lessonsPath(), saved);
  }

  private think(state: PageState, rejected = ''): { thought: string; lesson: string; from: { x: number; y: number }; to: { x: number; y: number } } | null {
    const side = this.mine();
    const marker = side === '黑' ? '黑' : '红';
    const steps = this.useRoom || state.steps.length > 0 ? state.steps : this.landed;
    const cycle = new Set<string>();
    const counts = new Map<string, number>();
    for (const step of steps.filter((item) => item.side.startsWith(marker)).slice(-8)) {
      for (const key of [`${step.fromX},${step.fromY}-${step.toX},${step.toY}`, `${step.toX},${step.toY}-${step.fromX},${step.fromY}`]) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    for (const [key, count] of counts) if (count >= 2) cycle.add(key);
    const lastOwn = [...steps].reverse().find((step) => step.side.startsWith(marker));
    if (lastOwn) cycle.add(`${lastOwn.toX},${lastOwn.toY}-${lastOwn.fromX},${lastOwn.fromY}`);
    for (const key of this.blocked) cycle.add(key);
    for (const key of this.played.slice(-4)) cycle.add(key);
    const ranked = advise(steps, side, this.avoidMoves(steps, side));
    const open = ranked.filter((move) => {
      const key = `${move.fromX},${move.fromY}-${move.toX},${move.toY}`;
      return !cycle.has(key) && !rejected.includes(`(${move.fromX},${move.fromY})→(${move.toX},${move.toY})`);
    });
    const move = (open.length ? open : ranked.filter((item) => !this.blocked.includes(`${item.fromX},${item.fromY}-${item.toX},${item.toY}`)))[0] ?? ranked[0];
    if (!move) return null;
    return {
      thought: move.note,
      lesson: '',
      from: { x: move.fromX, y: move.fromY },
      to: { x: move.toX, y: move.toY },
    };
  }

  private async dismissInvite(): Promise<void> {
    const page = this.page;
    if (!page) return;
    await page.evaluate(`(() => {
      const ad = document.querySelector('#google_vignette');
      if (ad) ad.remove();
      const overlay = [...document.querySelectorAll('.van-overlay')].find((node) => getComputedStyle(node).display !== 'none' && node.getBoundingClientRect().width > 80);
      if (!overlay) return;
      const text = (overlay.innerText || '').replace(/\\s+/g, '');
      if (!text.includes('邀请')) return;
      const button = [...overlay.querySelectorAll('button')].find((node) => (node.innerText || '').replace(/\\s+/g, '') === '拒绝');
      if (button) button.click();
    })()`).catch(() => undefined);
  }

  private async dismissInstallPrompt(): Promise<void> {
    const page = this.page;
    if (!page) return;
    await page.evaluate(`(() => {
      const refuse = ["取消", "不安装", "不用了", "以后再说", "关闭", "暂不"];
      const nodes = [...document.querySelectorAll("button, [role=button]")];
      if (!document.body || !document.body.innerText.includes("安装")) return;
      const target = nodes.find((node) => refuse.includes((node.textContent || "").trim()));
      if (target) target.click();
    })()`).catch(() => undefined);
  }

  private async attemptMove(from: { x: number; y: number }, to: { x: number; y: number }): Promise<boolean> {
    return this.tryNudges(from, to);
  }

  private async boardStamp(): Promise<number> {
    const page = this.page;
    if (!page) return 0;
    const stamp = await page.evaluate(`(() => {
      const canvas = [...document.querySelectorAll("canvas")].filter((node) => node.getBoundingClientRect().width > 80).sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
      if (!canvas) return 0;
      const ctx = canvas.getContext("2d");
      if (!ctx) return 0;
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let hash = 0;
      for (let i = 0; i < data.length; i += 160) hash = (hash * 33 + data[i] + data[i + 1]) >>> 0;
      return hash;
    })()`);
    return typeof stamp === 'number' ? stamp : 0;
  }

  private async tryNudges(from: { x: number; y: number }, to: { x: number; y: number }): Promise<boolean> {
    await this.dismissInvite();
    const online = this.liveUrl(this.page).includes('/game/personal/');
    const nudges: Array<[number, number]> = [[0, 0], [6, 0]];
    for (const [dx, dy] of nudges) {
      const before = online ? this.roomMoves.length : (await this.readState()).steps.length;
      await this.page?.bringToFront();
      const fromScreen = this.onScreen(from);
      const toScreen = this.onScreen(to);
      await this.clickSquare(fromScreen.x, fromScreen.y, dx, dy);
      await this.pause(120);
      const selected = online ? 0 : await this.boardStamp();
      await this.clickSquare(toScreen.x, toScreen.y, dx, dy);
      if (await this.waitForCount(before + 1, online ? 900 : 700)) return true;
      if (online) continue;
      const moved = await this.boardStamp();
      if (selected && moved && moved !== selected) return true;
    }
    return false;
  }

  private chromeData(): string {
    return join(homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'User Data');
  }

  private edgeData(): string {
    return join(homedir(), 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data');
  }

  private async connectPort(port: number): Promise<Browser | null> {
    try {
      return await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
    } catch {
      return null;
    }
  }

  private ownDataDir(): string {
    return join(this.dataDir, 'xiangqi-browser');
  }

  private disableUserDebugging(): void {
    for (const dir of [this.chromeData(), this.edgeData()]) {
      const file = join(dir, 'Local State');
      if (!existsSync(file)) continue;
      try {
        const state = JSON.parse(readFileSync(file, 'utf8')) as { devtools?: { remote_debugging?: Record<string, boolean> } };
        if (state.devtools?.remote_debugging?.['user-enabled'] !== true) continue;
        state.devtools.remote_debugging['user-enabled'] = false;
        writeFileSync(file, JSON.stringify(state));
      } catch { /* the running browser may be holding this file */ }
    }
  }

  private async launchOwnBrowser(): Promise<Browser> {
    mkdirSync(this.ownDataDir(), { recursive: true });
    const child = spawn(browserPath(this.cfg.browserPath), [
      '--remote-debugging-port=9333',
      `--user-data-dir=${this.ownDataDir()}`,
      '--no-first-run',
      '--no-default-browser-check',
    ], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const browser = await this.connectPort(9333);
      if (browser) return browser;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error('象棋窗口没有打开。');
  }

  private async attachBrowser(): Promise<Browser> {
    const open = await this.connectPort(9333);
    if (open) return open;
    return this.launchOwnBrowser();
  }

  private liveUrl(page: Page | null): string {
    if (!page) return '';
    try {
      if (page.isClosed()) return '';
      return page.url();
    } catch {
      return '';
    }
  }

  private async focusOpenChess(): Promise<void> {
    if (!this.browser?.connected) return;
    const pages = (await this.browser.pages()).filter((page) => this.liveUrl(page).includes('chess.z3web.cn'));
    const games = pages.filter((page) => this.liveUrl(page).includes('/game/'));
    const pool = games.length ? games : pages;
    if (!pool.length) return;
    let chosen = pool[0];
    for (const page of pool) {
      const visible = await page.evaluate(`document.visibilityState`).catch(() => '');
      if (visible === 'visible') { chosen = page; break; }
    }
    this.page = chosen;
    await chosen.bringToFront();
  }

  private async confirmMatch(): Promise<void> {
    const page = this.page;
    if (!page) return;
    const side = await page.evaluate(`(() => {
      const clean = (node) => ((node && node.innerText) || '').replace(/\\s+/g, '');
      const text = clean(document.body);
      if (/你输了|你赢了|你超时了|打平手了/.test(text)) return '';
      if (document.querySelectorAll('.history-item').length > 0) return /分配到了黑方|分到黑方|执黑/.test(text) ? '黑方' : (/分配到了红方|分到红方|执红/.test(text) ? '红方' : '');
      const go = [...document.querySelectorAll('button,span')].find((node) => {
        const label = clean(node);
        if (label !== '确定' && label !== '准备' && label !== '开始对战') return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 20 && rect.height > 10;
      });
      if (go) go.click();
      if (/分配到了黑方|分到黑方|执黑/.test(text)) return '黑方';
      if (/分配到了红方|分到红方|执红/.test(text)) return '红方';
      return '';
    })()`);
    if (side === '黑方' || side === '红方') this.side = side;
  }

  private async sitIfRedTaken(): Promise<void> {
    const page = this.page;
    if (!page) return;
    const side = await page.evaluate(`(() => {
      const clean = (node) => ((node && node.innerText) || '').replace(/\\s+/g, '');
      const text = clean(document.body);
      const radios = [...document.querySelectorAll('.van-radio')];
      const red = radios.find((node) => clean(node) === '红方');
      const taken = /红方已被|红方已选|对方已选红|红方已占用/.test(text) || (red && (red.getAttribute('aria-disabled') === 'true' || String(red.className).includes('disabled')));
      if (!taken) return '';
      const black = radios.find((node) => clean(node) === '黑方');
      if (black) black.click();
      const go = [...document.querySelectorAll('button,span')].find((node) => ['准备', '开始对战', '坐下', '进入对局'].includes(clean(node)));
      if (go) go.click();
      return '黑方';
    })()`);
    if (side === '黑方') this.side = '黑方';
  }

  private async preferPlayedPage(): Promise<void> {
    if (!this.browser?.connected) return;
    if (this.liveUrl(this.page).includes('chess.z3web.cn')) {
      const visible = await this.page?.evaluate(`document.visibilityState`).catch(() => '');
      if (visible === 'visible') return;
    }
    const pages = (await this.browser.pages()).filter((page) => this.liveUrl(page).includes('/game/'));
    let best: Page | null = null;
    let bestN = 0;
    for (const page of pages) {
      const n = await page.evaluate(`document.querySelectorAll('.history-item').length`).catch(() => 0);
      const count = typeof n === 'number' ? n : 0;
      if (count > bestN) { best = page; bestN = count; }
    }
    if (best) this.page = best;
  }

  private async ensurePage(): Promise<void> {
    if (!this.browser?.connected) this.browser = await this.attachBrowser();
    const deadline = Date.now() + 8000;
    while (Date.now() <= deadline) {
      await this.focusOpenChess();
      if (this.liveUrl(this.page).includes('/game/')) {
        await this.armMoveLog(this.page);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    await this.focusOpenChess();
    if (this.liveUrl(this.page).includes('chess.z3web.cn') && this.page) {
      await this.armMoveLog(this.page);
      return;
    }
    const page = await this.browser.newPage();
    page.on('dialog', (dialog) => { void dialog.dismiss(); });
    this.page = page;
    await this.armMoveLog(page);
    this.log?.info('中国象棋浏览器已打开');
  }

  private playLog(): string {
    return join(this.dataDir, 'xiangqi-play.log');
  }

  private seedLog(): void {
    const file = this.playLog();
    if (existsSync(file)) return;
    const row = {
      t: '2026-11-01T12:20:00+08:00',
      event: '上一盘',
      result: '超时判负',
      codes: '1242 8070 0001 0111 1117',
      why: '记到的五步从开局对不上。开局每步只有30秒，程序却在等联机页面上没有的走棋记录。',
    };
    try {
      appendFileSync(file, JSON.stringify(row) + '\n');
    } catch { /* 记不下来也不要挡住下棋 */ }
  }

  private trace(event: string, detail: Record<string, string | number | boolean>): void {
    const row = { t: new Date().toISOString(), event, ...detail };
    this.log?.info(event, detail);
    try {
      appendFileSync(this.playLog(), JSON.stringify(row) + '\n');
    } catch { /* 记不下来也不要挡住下棋 */ }
  }

  /** 房间套接字上的每一步。创建房间前就挂上，两边的着法才不会漏。 */
  private noteWire(data: string): void {
    let msg: { type?: string; msg?: unknown } | null = null;
    try {
      msg = JSON.parse(data) as { type?: string; msg?: unknown };
    } catch {
      const start = data.indexOf('{');
      if (start < 0) return;
      try {
        msg = JSON.parse(data.slice(start)) as { type?: string; msg?: unknown };
      } catch {
        return;
      }
    }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'setGameInfo') {
      this.roomMoves = [];
      this.sawSetup = true;
      this.trace('新对局', { side: this.roomSide });
      return;
    }
    if (msg.type === 'chooseSide' && (msg.msg === 'RED' || msg.msg === 'BLACK')) {
      this.roomSide = msg.msg === 'BLACK' ? '黑方' : '红方';
      this.sawSetup = true;
      this.trace('座位', { side: this.roomSide });
      return;
    }
    if (msg.type === 'gameHistory' && msg.msg && typeof msg.msg === 'object') {
      const body = msg.msg as { history?: unknown; side?: string };
      if (!Array.isArray(body.history)) return;
      this.roomMoves = body.history.map((item) => String(item)).filter((code) => /^\d{4}/.test(code)).map((code) => code.slice(0, 4));
      if (body.side === 'RED' || body.side === 'BLACK') this.roomSide = body.side === 'BLACK' ? '黑方' : '红方';
      this.sawSetup = true;
      this.trace('补齐棋谱', { codes: this.roomMoves.length, side: this.roomSide });
      return;
    }
    if (msg.type === 'gameMove' && typeof msg.msg === 'string' && /^\d{4}/.test(msg.msg)) {
      const code = msg.msg.slice(0, 4);
      if (this.roomMoves[this.roomMoves.length - 1] === code) return;
      this.roomMoves.push(code);
      this.sawSetup = true;
      this.trace('着法', { code, codes: this.roomMoves.length, side: this.roomSide });
    }
  }

  private async attachSocket(page: Page, force = false): Promise<void> {
    if (!force && this.socket && this.socketPage === page) return;
    if (this.socket) {
      await this.socket.detach().catch(() => undefined);
      this.socket = null;
      this.socketPage = null;
    }
    try {
      const client = await page.createCDPSession();
      await client.send('Network.enable');
      const take = (event: { response?: { payloadData?: string } }) => {
        const payload = event.response?.payloadData;
        if (payload) this.noteWire(payload);
      };
      client.on('Network.webSocketFrameReceived', take);
      client.on('Network.webSocketFrameSent', take);
      this.socket = client;
      this.socketPage = page;
    } catch (error) {
      this.trace('棋谱接口没挂上', { err: error instanceof Error ? error.message : '失败' });
    }
  }

  /** 人机页面把每步写成 history-item。联机不写那份列表，但每步都会从同一套 0 到 8、0 到 9 的坐标发出。 */
  private async armMoveLog(page: Page): Promise<void> {
    const source = `(() => {
      if (window.__xqInstalled) return;
      window.__xqInstalled = true;
      if (!Array.isArray(window.__xqMoves)) window.__xqMoves = [];
      const note = (data) => {
        if (typeof data !== "string") return;
        let msg = null;
        try { msg = JSON.parse(data); } catch (err) { return; }
        if (!msg || typeof msg.type !== "string") return;
        if (msg.type === "entrySide" || msg.type === "setGameInfo") {
          window.__xqMoves = [];
          window.__xqReady = true;
          return;
        }
        if (msg.type === "gameHistory" && msg.msg && Array.isArray(msg.msg.history)) {
          window.__xqMoves = msg.msg.history.map((item) => String(item));
          window.__xqReady = true;
          return;
        }
        if (msg.type === "gameMove" && typeof msg.msg === "string" && /^\\d{4}/.test(msg.msg)) {
          const code = msg.msg.slice(0, 4);
          const list = window.__xqMoves;
          if (list[list.length - 1] !== code) list.push(code);
          window.__xqReady = true;
        }
      };
      const proto = window.WebSocket && window.WebSocket.prototype;
      if (!proto || proto.__xqHook) return;
      proto.__xqHook = true;
      const send = proto.send;
      proto.send = function(data) { note(data); return send.apply(this, arguments); };
      const desc = Object.getOwnPropertyDescriptor(proto, "onmessage");
      if (desc && desc.set && desc.get) {
        Object.defineProperty(proto, "onmessage", {
          configurable: true,
          enumerable: desc.enumerable,
          get() { return desc.get.call(this); },
          set(fn) {
            if (typeof fn !== "function" || fn.__xq) return desc.set.call(this, fn);
            const wrapped = function(ev) { note(ev && ev.data); return fn.apply(this, arguments); };
            wrapped.__xq = true;
            return desc.set.call(this, wrapped);
          },
        });
      }
    })()`;
    await page.evaluateOnNewDocument(source).catch(() => undefined);
    await page.evaluate(source).catch(() => undefined);
    await this.attachSocket(page);
  }

  private async clickSquare(x: number, y: number, dx = 0, dy = 0): Promise<void> {
    const page = this.page;
    if (!page) return;
    const point = await page.evaluate(`(() => {
      const canvas = [...document.querySelectorAll("canvas")]
        .filter((node) => node.getBoundingClientRect().width > 80)
        .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
      if (!canvas) return null;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      const w = canvas.width;
      const h = canvas.height;
      const img = ctx.getImageData(0, 0, w, h).data;
      const lum = (x, y) => {
        const i = (y * w + x) * 4;
        return (img[i] + img[i + 1] + img[i + 2]) / 3;
      };
      const scan = (horizontal) => {
        const hits = [];
        const limit = horizontal ? h : w;
        const other = horizontal ? w : h;
        for (let i = 0; i < limit; i++) {
          let dark = 0;
          let n = 0;
          for (let j = 0; j < other; j += 4) {
            n++;
            const value = horizontal ? lum(j, i) : lum(i, j);
            if (value < 140) dark++;
          }
          if (dark > n * 0.35) hits.push(i);
        }
        return hits;
      };
      const cluster = (points) => {
        const groups = [];
        for (const p of points) {
          const last = groups[groups.length - 1];
          if (!last || p - last[last.length - 1] > 6) groups.push([p]);
          else last.push(p);
        }
        return groups.map((g) => g[Math.floor(g.length / 2)]);
      };
      const extend = (centers, want, limit) => {
        if (centers.length === want) return centers;
        if (centers.length !== want - 1 || centers.length < 2) return null;
        const gaps = [];
        for (let i = 1; i < centers.length; i++) gaps.push(centers[i] - centers[i - 1]);
        gaps.sort((a, b) => a - b);
        const gap = gaps[Math.floor(gaps.length / 2)];
        const before = centers[0] - gap;
        const after = centers[centers.length - 1] + gap;
        const preferAfter = centers[0] <= limit - 1 - centers[centers.length - 1];
        if (preferAfter && after < limit) return centers.concat([after]);
        if (!preferAfter && before >= 0) return [before].concat(centers);
        if (after < limit) return centers.concat([after]);
        if (before >= 0) return [before].concat(centers);
        return null;
      };
      const ys = extend(cluster(scan(true)), 10, h);
      const xs = extend(cluster(scan(false)), 9, w);
      const fallbackX = ${JSON.stringify(FILE_X)}.map((v) => v * w / 825);
      const fallbackY = ${JSON.stringify(RANK_Y)}.map((v) => v * h / 825);
      const px = (xs || fallbackX)[${x - 1}];
      const py = (ys || fallbackY)[${y - 1}];
      if (px === undefined || py === undefined) return null;
      const rect = canvas.getBoundingClientRect();
      return { x: rect.left + px * rect.width / w, y: rect.top + py * rect.height / h };
    })()`) as { x: number; y: number } | null;
    if (!point) throw new Error('页面上没有棋盘。');
    await page.mouse.click(point.x + dx, point.y + dy);
  }

  private codesToSteps(codes: readonly string[]): Step[] {
    const steps: Step[] = [];
    for (let index = 0; index < codes.length; index++) {
      const code = String(codes[index] ?? '');
      if (!/^\d{4}/.test(code)) continue;
      steps.push({
        side: index % 2 === 0 ? '红方' : '黑方',
        piece: '',
        fromX: Number(code[0]) + 1,
        fromY: Number(code[1]) + 1,
        toX: Number(code[2]) + 1,
        toY: Number(code[3]) + 1,
      });
    }
    return steps;
  }

  /** 联机棋谱。坐标和人机 history-item 一样，页面上的 0 到 8 要加 1。对不上开局的记录不用。 */
  private async readRoom(): Promise<{ live: boolean; steps: Step[]; side: '' | '红方' | '黑方'; myTurn: boolean; playable: boolean; count: number }> {
    const page = this.page;
    const empty = { live: false, steps: [] as Step[], side: '' as const, myTurn: false, playable: true, count: 0 };
    if (!this.liveUrl(page).includes('/game/personal/')) return empty;
    let codes = this.roomMoves.slice();
    if (!codes.length) {
      const raw = await page.evaluate(`(() => ({ ready: window.__xqReady === true, moves: window.__xqMoves || [] }))()`) as { ready?: boolean; moves?: string[] };
      if (raw?.ready && Array.isArray(raw.moves)) {
        codes = raw.moves.map((item) => String(item)).filter((code) => /^\d{4}/.test(code)).map((code) => code.slice(0, 4));
      }
    }
    const steps = this.codesToSteps(codes);
    const playable = stepsPlayable(steps);
    return {
      live: true,
      steps: playable ? steps : [],
      side: this.roomSide,
      myTurn: false,
      playable,
      count: codes.length,
    };
  }

  private async readState(): Promise<PageState> {
    const page = this.page;
    if (!page) return { turn: '', level: '', steps: [], over: false, outcome: '', waitingStart: false };
    const raw = await page.evaluate(`(() => {
      const items = [...document.querySelectorAll('.history-item')].map((node) => node.textContent || '');
      const history = items.join('\\n');
      const text = document.body.innerText;
      const stepSource = items.length ? history : text;
      const turnMatch = text.match(/当前回合方：(红方|黑方)/);
      let turn = turnMatch ? turnMatch[1] : "";
      if (!turn) {
        const shown = (node) => node && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden";
        const clocks = [...document.querySelectorAll("span,p")].filter((node) => shown(node) && (node.innerText || "").replace(/\\s+/g, "").startsWith("倒计时"));
        for (const clock of clocks) {
          let node = clock.parentElement;
          for (let i = 0; i < 8 && node; i++) {
            const dots = [...node.querySelectorAll(".side-dot")];
            if (dots.length === 1) {
              const cls = String(dots[0].className);
              if (cls.includes("red")) turn = "红方";
              if (cls.includes("black")) turn = "黑方";
              break;
            }
            node = node.parentElement;
          }
          if (turn) break;
        }
      }
      const levelMatch = text.match(/当前AI等级：\\s*(初级|中级|高级)/);
      const steps = [];
      const re = /(红方|黑方)\\s*(\\S+)\\s*[（(](\\d+)\\s*[,，]\\s*(\\d+)[）)]\\s*[→>]+\\s*[（(](\\d+)\\s*[,，]\\s*(\\d+)[）)]/g;
      let match;
      while ((match = re.exec(stepSource))) {
        steps.push({
          side: match[1],
          piece: match[2],
          fromX: Number(match[3]),
          fromY: Number(match[4]),
          toX: Number(match[5]),
          toY: Number(match[6]),
        });
      }
      const sub = document.querySelector(".settle-wrapper .subtitles");
      const line = sub && sub.innerText ? sub.innerText.trim() : "";
      const judged = line || text;
      const liveClock = [...document.querySelectorAll("span,p")].some((node) => node.getClientRects().length > 0 && (node.innerText || "").replace(/\\s+/g, "").startsWith("倒计时"));
      const over = !liveClock && /跳过结算|你输了|你赢了|你超时了|打平手了|恭喜你获胜/.test(text);
      let seat = "";
      let outcome = "";
      if (over) {
        if (/你赢了|恭喜你获胜|获得本局胜利|挑战成功|红方胜利/.test(judged)) outcome = "胜";
        else if (/你输了|挑战失败|红方失败|惜败/.test(judged)) outcome = "负";
        else if (/打平|平手|和棋/.test(judged)) outcome = "平";
        else outcome = "结束";
      }
      return {
        turn: turn,
        seat: seat,
        level: levelMatch ? levelMatch[1] : "",
        steps: steps,
        over: over,
        outcome: outcome,
        waitingStart: text.includes("开始游戏"),
      };
    })()`) as PageState & { seat?: string };
    if (raw.seat === '红方' || raw.seat === '黑方') this.side = raw.seat;
    return { turn: raw.turn, level: raw.level, steps: raw.steps, over: raw.over, outcome: raw.outcome, waitingStart: raw.waitingStart };
  }

  private async waitForTurn(turn: string, timeoutMs: number): Promise<void> {
    const page = this.page;
    if (!page) return;
    await page.waitForFunction(`document.body && document.body.innerText.includes(${JSON.stringify(`当前回合方：${turn}`)})`, { timeout: timeoutMs });
  }

  private async waitForCount(count: number, timeoutMs: number): Promise<boolean> {
    const online = this.liveUrl(this.page).includes('/game/personal/');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.stopPlay) return false;
      const state = await this.readState();
      if (state.over) return false;
      const now = online ? this.roomMoves.length : state.steps.length;
      if (now >= count) return true;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return false;
  }

  private async waitForSteps(count: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await this.readState();
      if (this.stopPlay || state.over) return false;
      if (state.steps.length >= count) return true;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  }
}
