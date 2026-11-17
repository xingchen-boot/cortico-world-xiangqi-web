import type { Step } from './board.ts';

export interface Occupant {
  side: '红' | '黑';
  piece: string;
}

export interface ScoredMove {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  piece: string;
  capture: string;
  check: boolean;
  hanging: boolean;
  score: number;
  note: string;
}

const VALUE: Record<string, number> = {
  车: 9, 马: 4, 炮: 4.5, 砲: 4.5, 相: 2, 象: 2, 仕: 2, 士: 2, 兵: 1, 卒: 1, 帅: 100, 将: 100,
};

type Board = Map<string, Occupant>;

function key(x: number, y: number): string {
  return `${x},${y}`;
}

export function positionKey(board: Board): string {
  return [...board.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([at, occ]) => `${at}${occ.side}${occ.piece}`)
    .join(';');
}

function onBoard(x: number, y: number): boolean {
  return x >= 1 && x <= 9 && y >= 1 && y <= 10;
}

function palace(side: '红' | '黑', x: number, y: number): boolean {
  if (x < 4 || x > 6) return false;
  return side === '黑' ? y >= 1 && y <= 3 : y >= 8 && y <= 10;
}

function ownSide(side: '红' | '黑', y: number): boolean {
  return side === '黑' ? y <= 5 : y >= 6;
}

export function positionFromSteps(steps: readonly Step[]): Board {
  const board: Board = new Map();
  const put = (x: number, y: number, side: '红' | '黑', piece: string) => {
    board.set(key(x, y), { side, piece });
  };
  ['车', '马', '象', '士', '将', '士', '象', '马', '车'].forEach((piece, i) => put(i + 1, 1, '黑', piece));
  put(2, 3, '黑', '砲');
  put(8, 3, '黑', '砲');
  for (const x of [1, 3, 5, 7, 9]) put(x, 4, '黑', '卒');
  for (const x of [1, 3, 5, 7, 9]) put(x, 7, '红', '兵');
  put(2, 8, '红', '炮');
  put(8, 8, '红', '炮');
  ['车', '马', '相', '仕', '帅', '仕', '相', '马', '车'].forEach((piece, i) => put(i + 1, 10, '红', piece));
  for (const step of steps) {
    const from = board.get(key(step.fromX, step.fromY));
    board.delete(key(step.fromX, step.fromY));
    const side = step.side.startsWith('黑') ? '黑' : '红';
    board.set(key(step.toX, step.toY), { side, piece: from?.piece || step.piece });
  }
  return board;
}

function clone(board: Board): Board {
  return new Map(board);
}

function findKing(board: Board, side: '红' | '黑'): { x: number; y: number } | null {
  const name = side === '红' ? '帅' : '将';
  for (const [at, occ] of board) {
    if (occ.side === side && occ.piece === name) {
      const [x, y] = at.split(',').map(Number);
      return { x: x ?? 0, y: y ?? 0 };
    }
  }
  return null;
}

function facing(board: Board): boolean {
  const red = findKing(board, '红');
  const black = findKing(board, '黑');
  if (!red || !black || red.x !== black.x) return false;
  const step = red.y > black.y ? 1 : -1;
  for (let y = black.y + step; y !== red.y; y += step) {
    if (board.has(key(red.x, y))) return false;
  }
  return true;
}

function ray(board: Board, x: number, y: number, dx: number, dy: number, capture: boolean): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  let cx = x + dx;
  let cy = y + dy;
  if (!capture) {
    while (onBoard(cx, cy) && !board.has(key(cx, cy))) {
      out.push({ x: cx, y: cy });
      cx += dx;
      cy += dy;
    }
    return out;
  }
  while (onBoard(cx, cy) && !board.has(key(cx, cy))) {
    cx += dx;
    cy += dy;
  }
  if (!onBoard(cx, cy)) return out;
  cx += dx;
  cy += dy;
  while (onBoard(cx, cy) && !board.has(key(cx, cy))) {
    cx += dx;
    cy += dy;
  }
  if (onBoard(cx, cy)) out.push({ x: cx, y: cy });
  return out;
}

function destinations(board: Board, x: number, y: number, occ: Occupant): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  const push = (tx: number, ty: number) => {
    if (!onBoard(tx, ty)) return;
    const target = board.get(key(tx, ty));
    if (target && target.side === occ.side) return;
    out.push({ x: tx, y: ty });
  };
  if (occ.piece === '车') {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      let cx = x + dx;
      let cy = y + dy;
      while (onBoard(cx, cy)) {
        const target = board.get(key(cx, cy));
        if (!target) out.push({ x: cx, y: cy });
        else {
          if (target.side !== occ.side) out.push({ x: cx, y: cy });
          break;
        }
        cx += dx;
        cy += dy;
      }
    }
  } else if (occ.piece === '炮' || occ.piece === '砲') {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const sq of ray(board, x, y, dx, dy, false)) out.push(sq);
      for (const sq of ray(board, x, y, dx, dy, true)) {
        const target = board.get(key(sq.x, sq.y));
        if (target && target.side !== occ.side) out.push(sq);
      }
    }
  } else if (occ.piece === '马') {
    for (const [dx, dy] of [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]) {
      const legX = x + (Math.abs(dx) === 2 ? Math.sign(dx) : 0);
      const legY = y + (Math.abs(dy) === 2 ? Math.sign(dy) : 0);
      if (board.has(key(legX, legY))) continue;
      push(x + dx, y + dy);
    }
  } else if (occ.piece === '相' || occ.piece === '象') {
    for (const [dx, dy] of [[2, 2], [2, -2], [-2, 2], [-2, -2]]) {
      const tx = x + dx;
      const ty = y + dy;
      if (!ownSide(occ.side, ty)) continue;
      if (board.has(key(x + dx / 2, y + dy / 2))) continue;
      push(tx, ty);
    }
  } else if (occ.piece === '仕' || occ.piece === '士') {
    for (const [dx, dy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const tx = x + dx;
      const ty = y + dy;
      if (!palace(occ.side, tx, ty)) continue;
      push(tx, ty);
    }
  } else if (occ.piece === '帅' || occ.piece === '将') {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const tx = x + dx;
      const ty = y + dy;
      if (!palace(occ.side, tx, ty)) continue;
      push(tx, ty);
    }
  } else if (occ.piece === '兵' || occ.piece === '卒') {
    const forward = occ.side === '红' ? -1 : 1;
    push(x, y + forward);
    if ((occ.side === '红' && y <= 5) || (occ.side === '黑' && y >= 6)) {
      push(x + 1, y);
      push(x - 1, y);
    }
  }
  return out;
}

function kingAttacked(board: Board, side: '红' | '黑'): boolean {
  const king = findKing(board, side);
  if (!king) return true;
  if (facing(board)) return true;
  const enemy = other(side);
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    let cx = king.x + dx;
    let cy = king.y + dy;
    let screen = false;
    while (onBoard(cx, cy)) {
      const occ = board.get(key(cx, cy));
      if (!occ) {
        cx += dx;
        cy += dy;
        continue;
      }
      if (!screen) {
        if (occ.side === enemy && (occ.piece === '车' || occ.piece === '帅' || occ.piece === '将')) return true;
        screen = true;
      } else if (occ.side === enemy && (occ.piece === '炮' || occ.piece === '砲')) {
        return true;
      } else {
        break;
      }
      cx += dx;
      cy += dy;
    }
  }
  for (const [dx, dy] of [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]] as const) {
    const occ = board.get(key(king.x + dx, king.y + dy));
    if (!occ || occ.side !== enemy || occ.piece !== '马') continue;
    const legX = king.x + dx - (Math.abs(dx) === 2 ? Math.sign(dx) : 0);
    const legY = king.y + dy - (Math.abs(dy) === 2 ? Math.sign(dy) : 0);
    if (!board.has(key(legX, legY))) return true;
  }
  const pawn = enemy === '红' ? '兵' : '卒';
  for (const [dx, dy] of [[0, enemy === '红' ? 1 : -1], [1, 0], [-1, 0]] as const) {
    if (dx !== 0) {
      const py = king.y;
      if (enemy === '红' ? py > 5 : py < 6) continue;
    }
    const occ = board.get(key(king.x + dx, king.y + dy));
    if (occ && occ.side === enemy && occ.piece === pawn) return true;
  }
  for (const [dx, dy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
    const occ = board.get(key(king.x + dx, king.y + dy));
    if (!occ || occ.side !== enemy || (occ.piece !== '仕' && occ.piece !== '士')) continue;
    if (palace(enemy, king.x + dx, king.y + dy)) return true;
  }
  return false;
}

function inCheck(board: Board, side: '红' | '黑'): boolean {
  return kingAttacked(board, side);
}

function applyMove(board: Board, fromX: number, fromY: number, toX: number, toY: number): Board {
  const next = clone(board);
  const occ = next.get(key(fromX, fromY));
  next.delete(key(fromX, fromY));
  if (occ) next.set(key(toX, toY), occ);
  return next;
}

interface Play {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  piece: string;
  capture: string;
}

function other(side: '红' | '黑'): '红' | '黑' {
  return side === '红' ? '黑' : '红';
}

function spoken(piece: string): string {
  return piece === '砲' ? '炮' : piece;
}

function legalMoves(board: Board, side: '红' | '黑'): Play[] {
  const out: Play[] = [];
  for (const [at, occ] of board) {
    if (occ.side !== side) continue;
    const [x, y] = at.split(',').map(Number);
    const fromX = x ?? 0;
    const fromY = y ?? 0;
    for (const to of destinations(board, fromX, fromY, occ)) {
      const next = applyMove(board, fromX, fromY, to.x, to.y);
      if (inCheck(next, side)) continue;
      const captured = board.get(key(to.x, to.y));
      out.push({
        fromX, fromY, toX: to.x, toY: to.y, piece: occ.piece,
        capture: captured?.piece ?? '',
      });
    }
  }
  return out;
}

function material(board: Board, side: '红' | '黑'): number {
  let score = 0;
  for (const occ of board.values()) {
    const worth = VALUE[occ.piece] ?? 0;
    score += occ.side === side ? worth : -worth;
  }
  return score;
}

function squareAttackers(board: Board, attackerSide: '红' | '黑', x: number, y: number): Array<{ fromX: number; fromY: number; piece: string; value: number }> {
  const out: Array<{ fromX: number; fromY: number; piece: string; value: number }> = [];
  for (const [at, occ] of board) {
    if (occ.side !== attackerSide) continue;
    const [px, py] = at.split(',').map(Number);
    const fromX = px ?? 0;
    const fromY = py ?? 0;
    if (!destinations(board, fromX, fromY, occ).some((sq) => sq.x === x && sq.y === y)) continue;
    const next = applyMove(board, fromX, fromY, x, y);
    if (inCheck(next, attackerSide)) continue;
    out.push({ fromX, fromY, piece: occ.piece, value: VALUE[occ.piece] ?? 0 });
  }
  out.sort((a, b) => a.value - b.value);
  return out;
}

function captureValue(board: Board, attackerSide: '红' | '黑', x: number, y: number): number {
  const att = squareAttackers(board, attackerSide, x, y)[0];
  if (!att) return 0;
  const victim = board.get(key(x, y));
  const gained = victim ? VALUE[victim.piece] ?? 0 : 0;
  if (!gained) return 0;
  const next = applyMove(board, att.fromX, att.fromY, x, y);
  return Math.max(0, gained - captureValue(next, other(attackerSide), x, y));
}

function moveSee(board: Board, move: Play, side: '红' | '黑'): number {
  const gained = VALUE[move.capture] ?? 0;
  if (!gained) return 0;
  const next = applyMove(board, move.fromX, move.fromY, move.toX, move.toY);
  return gained - captureValue(next, other(side), move.toX, move.toY);
}

function aimAt(board: Board, move: Play, side: '红' | '黑'): string {
  let best = '';
  let worth = 0;
  for (const sq of destinations(board, move.toX, move.toY, { side, piece: move.piece })) {
    const occ = board.get(key(sq.x, sq.y));
    if (!occ || occ.side === side) continue;
    const value = VALUE[occ.piece] ?? 0;
    if (value > worth) {
      worth = value;
      best = spoken(occ.piece);
    }
  }
  return best;
}

function pick(seed: number, lines: string[]): string {
  return lines[Math.abs(seed) % lines.length] ?? lines[0] ?? '';
}

function voice(seed: number, line: string): string {
  const faces = ['(´･ω･`)', '(￣▽￣)', '(´-ω-`)'];
  if (seed % 4 !== 0) return line;
  return `${line}${faces[seed % faces.length] ?? ''}`;
}

function explain(board: Board, move: Play, side: '红' | '黑', replies: Play[], threatName: string, threatGain: number): { text: string; check: boolean; hanging: boolean } {
  const next = applyMove(board, move.fromX, move.fromY, move.toX, move.toY);
  const enemy = other(side);
  const check = inCheck(next, enemy);
  const piece = spoken(move.piece);
  const captured = spoken(move.capture);
  const seed = move.fromX * 9 + move.fromY * 4 + move.toX * 7 + move.toY;
  const got = VALUE[move.capture] ?? 0;
  const wing = move.fromX <= 3 ? '左边' : move.fromX >= 7 ? '右边' : '';
  const hanging = Boolean(move.capture) && threatName === piece && threatGain >= (VALUE[move.piece] ?? 0) - 0.2;
  const say = (line: string) => voice(seed, line);
  if (!replies.length) return { text: '', check, hanging: false };
  if (move.capture && threatName === piece && got - threatGain > 0.3) {
    return { text: say(pick(seed, [`${piece}不要了 我要他的${captured}`, `哼 用${piece}换他的${captured}`])), check, hanging: false };
  }
  if (move.capture && threatName && threatName !== piece && got > threatGain) {
    return { text: say(`${threatName}给他吃吧 我吃${captured}`), check, hanging };
  }
  if (move.capture && threatGain <= 0.2) return { text: say(pick(seed, [`吃他的${captured}`, `嘿嘿 吃${captured}`])), check, hanging: false };
  if (move.capture) return { text: say(`用${piece}换他的${captured}`), check, hanging };
  const aim = aimAt(next, move, side);
  if (check) return { text: say(aim ? `将军 还瞄着他的${aim}` : '将军'), check, hanging };
  if (captureValue(board, enemy, move.fromX, move.fromY) > 0.4) return { text: say(`这个${piece}先跑`), check, hanging };
  if (aim && (VALUE[aim] ?? 0) >= 2) return { text: say(`瞄着他的${aim}`), check, hanging };
  if (piece === '车') return { text: say(wing ? `${wing}的车出来` : '车出来'), check, hanging };
  if (piece === '马') return { text: say(wing ? `${wing}的马跳出来` : '马跳出来'), check, hanging };
  if (piece === '炮') return { text: say(wing ? `${wing}的炮挪一下` : '炮挪一下'), check, hanging };
  if (piece === '兵' || piece === '卒') return { text: say(wing ? `${wing}的${piece}拱一下` : `${piece}拱一下`), check, hanging };
  if (piece === '相' || piece === '象' || piece === '仕' || piece === '士') return { text: say(`补个${piece}`), check, hanging };
  return { text: say(`${piece}挪一格`), check, hanging };
}

function backRank(side: '红' | '黑', y: number): boolean {
  return side === '红' ? y === 10 : y === 1;
}

function placeValue(board: Board, side: '红' | '黑'): number {
  let score = 0;
  for (const [at, occ] of board) {
    const [xText, yText] = at.split(',');
    const x = Number(xText);
    const y = Number(yText);
    const sign = occ.side === side ? 1 : -1;
    const forward = occ.side === '红' ? 10 - y : y - 1;
    if (occ.piece === '仕' || occ.piece === '士' || occ.piece === '相' || occ.piece === '象') score += sign * 0.25;
    if (occ.piece === '车' || occ.piece === '马' || occ.piece === '炮' || occ.piece === '砲') {
      if (!backRank(occ.side, y)) score += sign * 0.15;
      score += sign * forward * 0.02;
    }
    if ((occ.piece === '兵' || occ.piece === '卒') && forward >= 5) score += sign * 0.2;
    if ((occ.piece === '帅' || occ.piece === '将') && x !== 5) score -= sign * 0.12;
  }
  return score;
}

function evalSide(board: Board, side: '红' | '黑'): number {
  return material(board, side) + placeValue(board, side);
}

function byCapture(moves: readonly Play[]): Play[] {
  return moves.slice().sort((a, b) => (VALUE[b.capture] ?? 0) - (VALUE[a.capture] ?? 0));
}

function qsearch(board: Board, side: '红' | '黑', alpha: number, beta: number, deadline: number, ply: number): { score: number; ok: boolean } {
  if (Date.now() > deadline) return { score: 0, ok: false };
  const stand = evalSide(board, side);
  if (stand >= beta) return { score: stand, ok: true };
  if (stand > alpha) alpha = stand;
  let best = stand;
  if (ply >= 4) return { score: best, ok: true };
  const captures = legalMoves(board, side)
    .filter((move) => move.capture && moveSee(board, move, side) > 0)
    .sort((a, b) => moveSee(board, b, side) - moveSee(board, a, side));
  for (const move of captures) {
    const next = applyMove(board, move.fromX, move.fromY, move.toX, move.toY);
    const child = qsearch(next, other(side), -beta, -alpha, deadline, ply + 1);
    if (!child.ok) return { score: 0, ok: false };
    const score = -child.score;
    if (score > best) best = score;
    if (score > alpha) alpha = score;
    if (alpha >= beta) break;
  }
  return { score: best, ok: true };
}

function negamax(board: Board, side: '红' | '黑', depth: number, alpha: number, beta: number, deadline: number): { score: number; ok: boolean } {
  if (Date.now() > deadline) return { score: 0, ok: false };
  if (depth <= 0) return qsearch(board, side, alpha, beta, deadline, 0);
  const moves = legalMoves(board, side);
  if (!moves.length) return { score: inCheck(board, side) ? -500 - depth : 0, ok: true };
  let best = -1000;
  for (const move of byCapture(moves)) {
    const next = applyMove(board, move.fromX, move.fromY, move.toX, move.toY);
    const child = negamax(next, other(side), depth - 1, -beta, -alpha, deadline);
    if (!child.ok) return { score: 0, ok: false };
    const score = -child.score;
    if (score > best) best = score;
    if (score > alpha) alpha = score;
    if (alpha >= beta) break;
  }
  return { score: best, ok: true };
}

export interface Lesson {
  key: string;
  side: '红' | '黑';
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  drop: number;
  note: string;
}

function sameSquare(move: Play, step: Step): boolean {
  return move.fromX === step.fromX && move.fromY === step.fromY && move.toX === step.toX && move.toY === step.toY;
}

/** 她走完、对方应完之后，净少了不少于 2 的那一手。同样局面以后避开。 */
export function lessonsFromSteps(steps: readonly Step[], seat: '红' | '黑'): Lesson[] {
  const marker = seat === '黑' ? '黑' : '红';
  const out: Lesson[] = [];
  let board = positionFromSteps([]);
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step) break;
    const side: '红' | '黑' = step.side.startsWith('黑') ? '黑' : '红';
    if (!legalMoves(board, side).some((move) => sameSquare(move, step))) break;
    const reply = steps[i + 1];
    if (step.side.startsWith(marker) && reply && !reply.side.startsWith(marker)) {
      const replySide: '红' | '黑' = reply.side.startsWith('黑') ? '黑' : '红';
      const afterMine = applyMove(board, step.fromX, step.fromY, step.toX, step.toY);
      if (legalMoves(afterMine, replySide).some((move) => sameSquare(move, reply))) {
        const after = applyMove(afterMine, reply.fromX, reply.fromY, reply.toX, reply.toY);
        const drop = material(board, seat) - material(after, seat);
        if (drop >= 2) {
          const piece = board.get(key(step.fromX, step.fromY))?.piece ?? '';
          const target = board.get(key(step.toX, step.toY));
          const eat = target ? `吃${target.piece}` : '走';
          const lost = Math.round(drop * 10) / 10;
          out.push({
            key: positionKey(board),
            side: seat,
            fromX: step.fromX,
            fromY: step.fromY,
            toX: step.toX,
            toY: step.toY,
            drop: lost,
            note: `${marker}${piece} (${step.fromX},${step.fromY})→(${step.toX},${step.toY}) ${eat} 这一手之后净少了${lost}`,
          });
        }
      }
    }
    board = applyMove(board, step.fromX, step.fromY, step.toX, step.toY);
  }
  return out;
}

export function advise(steps: readonly Step[], side: '红' | '黑', avoid: ReadonlySet<string> = new Set()): ScoredMove[] {
  const board = positionFromSteps(steps);
  const enemy = other(side);
  const marker = side === '黑' ? '黑' : '红';
  const ownLast = [...steps].reverse().find((step) => step.side.startsWith(marker));
  const root = legalMoves(board, side);
  if (!root.length) return [];
  const onePly = (move: Play): number => {
    const next = applyMove(board, move.fromX, move.fromY, move.toX, move.toY);
    const replies = legalMoves(next, enemy);
    let threat = 0;
    for (const reply of replies) {
      if (!reply.capture) continue;
      const gain = moveSee(next, reply, enemy);
      if (gain > threat) threat = gain;
    }
    const forward = side === '红' ? move.fromY - move.toY : move.toY - move.fromY;
    let score = replies.length ? material(next, side) - threat : 200;
    if ((move.piece === '车' || move.piece === '马' || move.piece === '炮' || move.piece === '砲') && backRank(side, move.fromY) && !backRank(side, move.toY)) score += 0.18;
    if (forward > 0) score += Math.min(forward, 3) * 0.04;
    if (ownLast && move.toX === ownLast.fromX && move.toY === ownLast.fromY && move.fromX === ownLast.toX && move.fromY === ownLast.toY) score -= 3;
    if (avoid.has(`${move.fromX},${move.fromY}-${move.toX},${move.toY}`)) score -= 8;
    return score;
  };
  let chosen = root.map((move) => ({ move, score: onePly(move) })).sort((a, b) => b.score - a.score);
  const deadline = Date.now() + 2800;
  const undo = (move: Play): boolean => Boolean(ownLast && move.toX === ownLast.fromX && move.toY === ownLast.fromY && move.fromX === ownLast.toX && move.fromY === ownLast.toY);
  const deepen = (focus: Array<{ move: Play; score: number }>, depth: number): boolean => {
    const trial: Array<{ move: Play; score: number }> = [];
    for (const item of focus) {
      if (Date.now() > deadline) return false;
      const move = item.move;
      const next = applyMove(board, move.fromX, move.fromY, move.toX, move.toY);
      const child = negamax(next, enemy, depth, -800, 800, deadline);
      if (!child.ok) return false;
      const known = avoid.has(`${move.fromX},${move.fromY}-${move.toX},${move.toY}`) ? 8 : 0;
      trial.push({ move, score: -child.score - (undo(move) ? 3 : 0) - known });
    }
    const rest = chosen.filter((item) => !focus.includes(item));
    chosen = trial.concat(rest).sort((a, b) => b.score - a.score);
    return true;
  };
  if (deepen(chosen.slice(0, 12), 2)) deepen(chosen.slice(12), 2);
  const best = chosen[0];
  if (!best) return [];
  const next = applyMove(board, best.move.fromX, best.move.fromY, best.move.toX, best.move.toY);
  const replies = legalMoves(next, enemy);
  let threatGain = 0;
  let threatName = '';
  for (const reply of replies) {
    if (!reply.capture) continue;
    const gain = moveSee(next, reply, enemy);
    if (gain > threatGain) {
      threatGain = gain;
      threatName = spoken(reply.capture);
    }
  }
  const said = explain(board, best.move, side, replies, threatName, threatGain);
  const scored: ScoredMove[] = chosen.map((item, index) => ({
    fromX: item.move.fromX, fromY: item.move.fromY, toX: item.move.toX, toY: item.move.toY,
    piece: item.move.piece, capture: item.move.capture,
    check: index === 0 ? said.check : false,
    hanging: index === 0 ? said.hanging : false,
    score: item.score,
    note: index === 0 ? said.text : '',
  }));
  return scored;
}

/** 这些步从标准开局一步步都走得通。对不上就说明中间漏了，不能当成当前局面。 */
export function reviewMoves(codes: readonly string[]): string {
  const steps: Step[] = codes.map((code, index) => ({
    side: index % 2 === 0 ? '红方' : '黑方',
    piece: '',
    fromX: Number(code[0]) + 1,
    fromY: Number(code[1]) + 1,
    toX: Number(code[2]) + 1,
    toY: Number(code[3]) + 1,
  }));
  const broke = firstIllegal(steps);
  const lastGood = broke ? broke - 1 : steps.length;
  const start = Math.max(0, lastGood - 24);
  const lines: string[] = [];
  for (let i = start; i < lastGood; i++) {
    lines.push(formatStep(steps, i));
  }
  const stop = broke
    ? `记下 ${steps.length} 手。前 ${lastGood} 手对得上开局。${formatStep(steps, broke - 1)} 当时没被当成能走的着，程序停在这一手。`
    : `记下 ${steps.length} 手，从开局都能对上。`;
  return `${stop}\n${lines.join('\n')}`;
}

function formatStep(steps: readonly Step[], index: number): string {
  const step = steps[index];
  if (!step) return '';
  const before = positionFromSteps(steps.slice(0, index));
  const piece = before.get(key(step.fromX, step.fromY))?.piece ?? '';
  const target = before.get(key(step.toX, step.toY));
  const eat = target ? ` 吃${target.piece}` : '';
  return `${index + 1}. ${step.side}${piece} (${step.fromX},${step.fromY})→(${step.toX},${step.toY})${eat}`;
}

function firstIllegal(steps: readonly Step[]): number {
  let board = positionFromSteps([]);
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step) return i + 1;
    const side: '红' | '黑' = step.side.startsWith('黑') ? '黑' : '红';
    const hit = legalMoves(board, side).some((move) => (
      move.fromX === step.fromX && move.fromY === step.fromY && move.toX === step.toX && move.toY === step.toY
    ));
    if (!hit) return i + 1;
    board = applyMove(board, step.fromX, step.fromY, step.toX, step.toY);
  }
  return 0;
}

export function stepsPlayable(steps: readonly Step[]): boolean {
  return firstIllegal(steps) === 0;
}

export function boardVerdict(steps: readonly Step[], mine: '红' | '黑'): '' | '胜' | '负' {
  const last = steps[steps.length - 1];
  if (!last) return '';
  const turn: '红' | '黑' | '' = last.side.startsWith('黑') ? '红' : last.side.startsWith('红') ? '黑' : '';
  if (!turn) return '';
  if (legalMoves(positionFromSteps(steps), turn).length > 0) return '';
  return turn === mine ? '负' : '胜';
}

export function describeCandidates(moves: readonly ScoredMove[], limit = 8): string {
  return moves.slice(0, limit).map((move, index) => (
    `${index + 1}. (${move.fromX},${move.fromY})→(${move.toX},${move.toY}) ${move.piece} ${move.note}`
  )).join('\n');
}
