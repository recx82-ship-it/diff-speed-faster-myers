// A fast drop-in for makefun-diff 1.0.0: run(input) returns make.fun's own patch of
// input { old, new }, two texts, as one string. Written from the competition's
// description of the rule (the header of makefun-diff 1.0.0): lines are cut after
// every "\n" only, lines are equal only when identical code units including the
// newline's presence, the edit script is the common prefix, then the common
// suffix, then Myers's greedy search with deletion preferred on ties, and the
// patch is the makefun-diff/1 header plus hunks of 3 lines of context.
//
// Speed comes from the shape of the work, not from a different answer:
//  - Lines are interned once, so every comparison in the search is an integer
//    comparison; the interning is exact (one id per distinct line), so the
//    search sees exactly the equalities the strings have.
//  - The search is Myers's greedy search, but only over the diagonals that
//    can still reach the end in time: a common subsequence found first (lines
//    unique to both texts, in their longest increasing order, filled in
//    between anchors) bounds the edit distance from above, and any diagonal
//    too far from the final diagonal to finish within that bound cannot hold
//    the winning path, so it is never walked. The bound is a genuine upper
//    bound, so the winning path is always inside the band and the script the
//    search returns is the unpruned search's script.
//  - The search keeps, per diagonal, only the furthest point it reaches, in
//    one flat buffer holding a snapshot per edit distance, and rebuilds the
//    one winning path by walking that buffer backwards with the same tie-break
//    the forward pass used. No object is allocated per step of the search, and
//    no path history is carried along: the buffer is the whole record.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const CONTEXT = 3;

/**
 * A text's lines and their interned ids. Each line keeps its "\n" (the last
 * one without, when the text does not end in one). The map is shared between
 * the two texts, so one line of text has one id wherever it appears.
 */
function tokenize(text, idsByLine, lines, ids) {
  let start = 0;
  for (;;) {
    const idx = text.indexOf('\n', start);
    let line;
    if (idx === -1) {
      if (start >= text.length) break;
      line = text.slice(start);
    } else {
      line = text.slice(start, idx + 1);
      start = idx + 1;
    }
    lines.push(line);
    let id = idsByLine.get(line);
    if (id === undefined) {
      id = idsByLine.size;
      idsByLine.set(line, id);
    }
    ids.push(id);
    if (idx === -1) break;
  }
}

/**
 * An upper bound on the edit distance between the id slices a and b: the
 * lines they share in a common subsequence, found from the lines unique to
 * both texts in their longest increasing order, with greedy matches filled in
 * between consecutive anchors. Any common subsequence of length L bounds the
 * distance by (N - L) + (M - L), and this one is built from genuine matches,
 * so the bound always holds.
 */
function upperBound(a, b, distinct) {
  const N = a.length;
  const M = b.length;
  const countA = new Int32Array(distinct);
  const countB = new Int32Array(distinct);
  for (let i = 0; i < N; i++) countA[a[i]]++;
  for (let j = 0; j < M; j++) countB[b[j]]++;
  // Where each line unique to the new text sits; -1 for any other line.
  const posB = new Int32Array(distinct).fill(-1);
  for (let j = 0; j < M; j++) if (countB[b[j]] === 1) posB[b[j]] = j;
  // The anchors: lines unique to both, in old-text order, with their
  // new-text positions; the longest increasing run of those positions.
  const anchorOld = [];
  const anchorNew = [];
  for (let i = 0; i < N; i++) {
    const id = a[i];
    if (countA[id] === 1 && countB[id] === 1) {
      anchorOld.push(i);
      anchorNew.push(posB[id]);
    }
  }
  const total = anchorOld.length;
  const tails = [];
  const tailsIdx = [];
  const prev = new Int32Array(total).fill(-1);
  for (let i = 0; i < total; i++) {
    const v = anchorNew[i];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tailsIdx[lo - 1];
    if (lo === tails.length) {
      tails.push(v);
      tailsIdx.push(i);
    } else {
      tails[lo] = v;
      tailsIdx[lo] = i;
    }
  }
  const anchors = [];
  let cur = tailsIdx.length === 0 ? -1 : tailsIdx[tailsIdx.length - 1];
  while (cur !== -1) {
    anchors.push([anchorOld[cur], anchorNew[cur]]);
    cur = prev[cur];
  }
  anchors.reverse();

  // Where each id sits in the new text, as one flat array of positions, so
  // the gaps can be filled without a map lookup per line.
  const starts = new Int32Array(distinct + 1);
  for (let j = 0; j < M; j++) starts[b[j] + 1]++;
  for (let id = 0; id < distinct; id++) starts[id + 1] += starts[id];
  const positions = new Int32Array(M);
  const filled = starts.slice(0, distinct);
  for (let j = 0; j < M; j++) positions[filled[b[j]]++] = j;
  const next = starts.slice(0, distinct);

  let matched = anchors.length;
  let prevOld = -1;
  let prevNew = -1;
  const stops = anchors.concat([[N, M]]);
  for (const stop of stops) {
    const stopOld = stop[0];
    const stopNew = stop[1];
    let j = prevNew + 1;
    for (let i = prevOld + 1; i < stopOld; i++) {
      const id = a[i];
      let p = next[id];
      const end = starts[id + 1];
      while (p < end && positions[p] < j) p++;
      if (p < end && positions[p] < stopNew) {
        next[id] = p + 1;
        j = positions[p] + 1;
        matched++;
      } else {
        next[id] = p;
      }
    }
    prevOld = stopOld;
    prevNew = stopNew;
  }
  return (N - matched) + (M - matched);
}

/**
 * The edit script's runs for the middle id slices a and b, as [{ kind, count }]
 * in order. Myers's greedy search: for d edits and each diagonal k from -d to
 * d in steps of 2, the furthest point on k is one old line past the furthest
 * (d-1)-point on k-1 (a deletion) or one new line past the furthest (d-1)-point
 * on k+1 (an insertion), whichever reaches further into the old text, the
 * deletion when both reach one point; a move past the end of either text is no
 * candidate; from that point the path follows every run of lines equal in both
 * as far as it goes; the first path to reach both ends wins. Positions here are
 * counts of lines consumed, so a diagonal's point is (x, x - k) and the furthest
 * x on k is what the record holds. Only the diagonals that can still reach the
 * final diagonal within the upper bound are walked; the bound is genuine, so
 * the winning path is always among them.
 *
 * The record is one flat buffer: snapshot d holds the furthest point per
 * diagonal after d edits (and its snake), at buffer index off(d) + k + d + 2,
 * where off(d) = d * d + 4 * d is the snapshot's start. A point is stored one
 * higher than its count, so 0 means a diagonal no path reached and the buffer
 * needs no fill: it arrives zeroed. Two spare slots at each end mean the
 * k - 1 and k + 1 reads of the next d never run off the snapshot: they land on
 * the zero padding instead. The buffer starts sized for the bound and doubles
 * if the search ever runs past it.
 */
function editRuns(a, b, bound) {
  const N = a.length;
  const M = b.length;
  const lastK = N - M;
  const off = (d) => d * d + 4 * d;

  let cap = bound;
  if ((cap + 1) * (cap + 5) > 300_000_000) cap = 1024;
  let buf = new Int32Array((cap + 1) * (cap + 5));
  const ensure = (d) => {
    if (off(d + 1) <= buf.length) return;
    let nextCap = cap * 2;
    while (off(nextCap + 1) < off(d + 1)) nextCap *= 2;
    const grown = new Int32Array((nextCap + 1) * (nextCap + 5));
    grown.set(buf);
    buf = grown;
    cap = nextCap;
  };

  let x = 0;
  while (x < N && x < M && a[x] === b[x]) x++;
  buf[2] = x + 1;
  if (x === N && x === M) return [];

  let D = -1;
  let kEnd = 0;
  outer: for (let d = 1; d <= bound; d++) {
    ensure(d);
    const base = off(d) + d + 2;
    const prevBase = off(d - 1) + d + 1;
    let kLo = Math.max(-d, lastK - (bound - d));
    if (((kLo - d) & 1) !== 0) kLo++;
    const kHi = Math.min(d, lastK + (bound - d));
    for (let k = kLo; k <= kHi; k += 2) {
      // The (d-1)-points, stored one higher than their count (0: no path).
      const sDel = buf[prevBase + k - 1];
      const sIns = buf[prevBase + k + 1];
      let xDel = -1;
      let xIns = -1;
      if (sDel > 0 && sDel - 1 < N) xDel = sDel;
      if (sIns > 0 && sIns - 1 - k <= M) xIns = sIns - 1;
      if (xDel < 0 && xIns < 0) continue;
      // Further into the old text wins; the deletion wins a tie.
      let xx = xDel >= 0 && (xIns < 0 || xDel >= xIns) ? xDel : xIns;
      let y = xx - k;
      while (xx < N && y < M && a[xx] === b[y]) {
        xx++;
        y++;
      }
      buf[base + k] = xx + 1;
      if (xx === N && y === M) {
        D = d;
        kEnd = k;
        break outer;
      }
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the winning path backwards. At each d the move that reached (x, y)
  // is the one the forward pass would have picked from the (d-1)-points, so
  // the same comparison, with the same guards, names it again; the snake
  // before it is the kept lines between the move's landing point and (x, y).
  const rev = [];
  x = N;
  let k = kEnd;
  for (let d = D; d >= 1; d--) {
    const prevBase = off(d - 1) + d + 1;
    const sDel = buf[prevBase + k - 1];
    const sIns = buf[prevBase + k + 1];
    let isDel;
    let prevX;
    let prevK;
    const canDel = sDel > 0 && sDel - 1 < N;
    const canIns = sIns > 0 && sIns - 1 - k <= M;
    if (canDel && (!canIns || sDel >= sIns - 1)) {
      isDel = true;
      prevX = sDel - 1;
      prevK = k - 1;
    } else {
      isDel = false;
      prevX = sIns - 1;
      prevK = k + 1;
    }
    const landX = prevX + (isDel ? 1 : 0);
    const keeps = x - landX;
    if (keeps > 0) rev.push([KEEP, keeps]);
    rev.push([isDel ? DELETE : INSERT, 1]);
    x = prevX;
    k = prevK;
  }
  if (buf[2] > 1) rev.push([KEEP, buf[2] - 1]);

  // Reverse, merging runs of one kind that the steps left side by side.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const [kind, count] = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.charCodeAt(line.length - 1) === 10 ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;

  // Identical texts are the header line alone; the line count is the newlines
  // plus one for a non-empty last line that has none.
  if (oldText === newText) {
    let n = 0;
    let at = -1;
    for (;;) {
      at = oldText.indexOf('\n', at + 1);
      if (at === -1) break;
      n++;
    }
    if (oldText.length > 0 && oldText.charCodeAt(oldText.length - 1) !== 10) n++;
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }

  const idsByLine = new Map();
  const aLines = [];
  const bLines = [];
  const aIds = [];
  const bIds = [];
  tokenize(oldText, idsByLine, aLines, aIds);
  tokenize(newText, idsByLine, bLines, bIds);
  const n = aLines.length;
  const m = bLines.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const aMid = Int32Array.from(aIds.slice(prefix, n - suffix));
  const bMid = Int32Array.from(bIds.slice(prefix, m - suffix));
  const bound = upperBound(aMid, bMid, idsByLine.size);

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(aMid, bMid, bound));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
