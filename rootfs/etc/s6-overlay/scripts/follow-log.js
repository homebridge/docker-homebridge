'use strict'
// Follows /homebridge/homebridge.log and writes it to stdout, which Docker turns into `docker logs`.
//
// Usage: node follow-log.js <file> [lines at start]
//
// It is `tail -F <file>`, with one difference. hb-service trims the log in place: it empties the file, then
// writes the newest part of it back (the last `log.truncateSize` bytes, 200 KB by default, from a line break).
// `tail -F` sees the file shrink and prints it again from the start, so `docker logs` showed hours or days of old
// lines as new ones (homebridge/docker-homebridge#1122). This follower remembers the end of what it printed. When
// the file shrinks and starts with a piece of that, it carries on after that piece. Lines written after the trim
// are printed once, as usual.
//
// When the file shrinks and does not start with what was printed (the file was emptied, or more was kept than is
// remembered), it is printed from the start, as `tail -F` does: a line is never lost.

const fs = require('node:fs')

const FILE = process.argv[2]
const START_LINES = Number.parseInt(process.argv[3] ?? '10', 10)
// How much of the end of the log is remembered. hb-service keeps 200 KB by default.
const HISTORY_BYTES = Number.parseInt(process.env.HB_LOG_FOLLOW_HISTORY ?? '', 10) || 2 * 1024 * 1024
const POLL_MS = Number.parseInt(process.env.HB_LOG_FOLLOW_POLL_MS ?? '', 10) || 500
const READ_CHUNK = 1024 * 1024
// how long to wait for hb-service to finish writing back the part it keeps, before printing what is there
const TRIM_WAIT_MS = 5000

if (!FILE) {
  process.stderr.write('Usage: follow-log.js <file> [lines at start]\n')
  process.exit(2)
}

let fd = null
let ino = null
let pos = 0
let history = Buffer.alloc(0)
// true after the file shrank, until it is clear where the part written back ends
let trimmed = false
let trimmedAt = 0

process.stdout.on('error', (e) => {
  if (e.code === 'EPIPE') {
    process.exit(0)
  }
  throw e
})

function remember(chunk) {
  history = history.length + chunk.length <= HISTORY_BYTES
    ? Buffer.concat([history, chunk])
    : Buffer.concat([history, chunk]).subarray(-HISTORY_BYTES)
}

function emit(chunk) {
  if (chunk.length > 0) {
    process.stdout.write(chunk)
    remember(chunk)
  }
}

function readRange(start, end) {
  const out = []
  for (let at = start; at < end;) {
    const buffer = Buffer.alloc(Math.min(READ_CHUNK, end - at))
    const n = fs.readSync(fd, buffer, 0, buffer.length, at)
    if (n === 0) {
      break
    }
    out.push(buffer.subarray(0, n))
    at += n
  }
  return Buffer.concat(out)
}

// Where to start in a file seen for the first time: the start of its last START_LINES lines
function startPosition(size) {
  if (START_LINES <= 0) {
    return size
  }
  const from = Math.max(0, size - 64 * 1024)
  const tail = readRange(from, size)
  let breaks = 0
  for (let i = tail.length - 1; i >= 0; i--) {
    // a line break at the very end ends the last line; it does not start one
    if (tail[i] === 0x0A && i !== tail.length - 1) {
      breaks++
      if (breaks === START_LINES) {
        return from + i + 1
      }
    }
  }
  return from
}

// After a trim the file starts with the newest part of the old log, from a line break. Returns how many bytes at
// the start of `head` are that part: a number when found, null when `head` may still be part-way through it, or
// -1 when the file does not start with anything printed.
function alreadyPrinted(head) {
  const firstBreak = head.indexOf(0x0A)
  if (firstBreak === -1) {
    // not one whole line yet: wait while it may still be the part written back
    return isPrefixOfSuffix(head) ? null : -1
  }
  const firstLine = head.subarray(0, firstBreak + 1)
  // every place the remembered log has that line at the start of a line; the earliest one is the longest piece
  for (let at = history.indexOf(firstLine); at !== -1; at = history.indexOf(firstLine, at + 1)) {
    if (at > 0 && history[at - 1] !== 0x0A) {
      continue
    }
    const piece = history.subarray(at)
    if (head.length >= piece.length) {
      if (head.subarray(0, piece.length).equals(piece)) {
        return piece.length
      }
    } else if (piece.subarray(0, head.length).equals(head)) {
      // the file holds only part of the piece so far: hb-service is still writing it back
      return null
    }
  }
  return -1
}

function isPrefixOfSuffix(head) {
  for (let at = history.lastIndexOf(0x0A); at !== -1; at = at > 0 ? history.lastIndexOf(0x0A, at - 1) : -1) {
    const piece = history.subarray(at + 1)
    if (piece.length >= head.length && piece.subarray(0, head.length).equals(head)) {
      return true
    }
  }
  return history.length >= head.length && history.subarray(0, head.length).equals(head)
}

function close() {
  if (fd !== null) {
    fs.closeSync(fd)
  }
  fd = null
  ino = null
}

function poll() {
  let st
  try {
    st = fs.statSync(FILE)
  } catch {
    // not there (yet, or while it is replaced): wait for it
    close()
    return
  }

  if (fd === null || st.ino !== ino) {
    const first = fd === null && ino === null && history.length === 0
    close()
    try {
      fd = fs.openSync(FILE, 'r')
    } catch {
      return
    }
    ino = fs.fstatSync(fd).ino
    // a new file (created or put in place of the old one) is printed from the start, like tail -F
    pos = 0
    if (first) {
      // at start only the last lines are printed, but all of the end of the log is remembered: a trim soon after
      // the start keeps more than those lines, and they are in the log already
      const size = fs.fstatSync(fd).size
      pos = startPosition(size)
      history = readRange(Math.max(0, pos - HISTORY_BYTES), pos)
    }
    trimmed = false
  }

  const size = fs.fstatSync(fd).size

  if (size < pos) {
    trimmed = true
    trimmedAt = Date.now()
    pos = 0
  }

  if (trimmed) {
    if (size === 0) {
      return
    }
    const head = readRange(0, size)
    let printed = alreadyPrinted(head)
    if (printed === null) {
      if (Date.now() - trimmedAt < TRIM_WAIT_MS) {
        return
      }
      printed = -1
    }
    trimmed = false
    if (printed === -1) {
      // not the end of the old log: print the file as it is, as tail -F would
      history = Buffer.alloc(0)
      emit(head)
    } else {
      emit(head.subarray(printed))
    }
    pos = size
    return
  }

  if (size > pos) {
    emit(readRange(pos, size))
    pos = size
  }
}

poll()
setInterval(poll, POLL_MS)
