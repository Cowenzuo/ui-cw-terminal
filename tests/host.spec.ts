/**
 * /terminal channel tests: the handler factory is exercised directly with a
 * fake PTY seam (PassThrough output streams, recorded writes, scripted
 * exits) — no real shell, no host ctx.
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { createTerminalHandler } from '../src/handler.ts'

interface FakeHandleState {
  writes: string[]
  terminated: boolean
  exitCode: number | null
  output: PassThrough
  /** Script the process exit: resolves the done promise with this code. */
  exitNow: (code: number | null) => void
}

function fakeHandle(state: FakeHandleState = {
  writes: [],
  terminated: false,
  exitCode: null,
  output: new PassThrough(),
  exitNow: () => {},
}): SubprocessTerminalHandle {
  return {
    pid: 1234,
    output: state.output,
    done: new Promise((resolve) => {
      state.exitNow = (code) => { resolve({ exitCode: code, signal: null }) }
    }),
    write: async (data) => { state.writes.push(data) },
    inspectForeground: async () => undefined,
    signalForeground: async () => 0,
    terminate: async () => { state.terminated = true },
  }
}

/** A spawner recording every spec plus the handle it produces. */
function fakeSpawner() {
  const specs: SubprocessTerminalSpawnSpec[] = []
  const handles: FakeHandleState[] = []
  const spawn = async (spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> => {
    specs.push(spec)
    const state: FakeHandleState = {
      writes: [], terminated: false, exitCode: null,
      output: new PassThrough(), exitNow: () => {},
    }
    handles.push(state)
    return fakeHandle(state)
  }
  return { spawn, specs, handles }
}

const signal = new AbortController().signal
const WORKSPACE = 'D:\\work'

describe('terminal create/list', () => {
  it('auto-creates a default terminal when a workspace has no record', async () => {
    const { spawn, specs } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn, shellArgv: ['powershell.exe'] })
    const result = await handler('list', { workspace: WORKSPACE }, signal) as {
      ok: true
      value: { workspace: string; terminals: { id: string; title: string; cwd: string; running: boolean }[] }
    }
    expect(result.ok).toBe(true)
    expect(result.value.terminals).toHaveLength(1)
    expect(result.value.terminals[0]).toMatchObject({ title: 'Terminal 1', cwd: WORKSPACE, running: true })
    expect(specs[0]).toMatchObject({ argv: ['powershell.exe'], cwd: WORKSPACE, rows: 40, cols: 120 })
  })

  it('creates a second terminal with an explicit cwd and title', async () => {
    const { spawn } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn })
    const first = await handler('list', { workspace: WORKSPACE }, signal)
    expect(first.ok).toBe(true)
    const created = await handler('create', { workspace: WORKSPACE, cwd: 'D:\\work\\sub', title: 'build' }, signal) as {
      ok: true
      value: { title: string; cwd: string; id: string }
    }
    expect(created.ok).toBe(true)
    expect(created.value).toMatchObject({ title: 'build', cwd: 'D:\\work\\sub' })
    expect(created.value.id).not.toBe((first as { value: { terminals: { id: string }[] } }).value.terminals[0]!.id)
  })

  it('refuses a workspace that is not fully qualified', async () => {
    const handler = createTerminalHandler({ spawnTerminal: fakeSpawner().spawn })
    const result = await handler('list', { workspace: 'relative/path' }, signal)
    expect(result).toMatchObject({ ok: false, error: { code: 'directory-unreadable' } })
  })

  it('enforces the per-workspace capacity', async () => {
    const { spawn } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn, maxPerWorkspace: 1 })
    const first = await handler('list', { workspace: WORKSPACE }, signal)
    expect(first.ok).toBe(true)
    const second = await handler('create', { workspace: WORKSPACE }, signal)
    expect(second).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })
})

describe('terminal send/read/clear', () => {
  it('forwards typed input to the PTY', async () => {
    const { spawn, handles } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    const sent = await handler('send', { workspace: WORKSPACE, id, data: 'git status\r' }, signal)
    expect(sent).toEqual({ ok: true, value: { ok: true } })
    expect(handles[0]!.writes).toEqual(['git status\r'])
  })

  it('returns incremental output since the client offset', async () => {
    const { spawn, handles } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    handles[0]!.output.write('prompt> ')
    const first = await handler('read', { workspace: WORKSPACE, id, offset: 0 }, signal) as { value: { delta: string; offset: number; reset: boolean } }
    expect(first).toMatchObject({ value: { delta: 'prompt> ', offset: 8, reset: false } })
    handles[0]!.output.write('done\r\n')
    const second = await handler('read', { workspace: WORKSPACE, id, offset: first.value.offset }, signal) as { value: { delta: string; offset: number } }
    expect(second.value.delta).toBe('done\r\n')
    const idle = await handler('read', { workspace: WORKSPACE, id, offset: second.value.offset }, signal) as { value: { delta: string } }
    expect(idle.value.delta).toBe('')
  })

  it('signals reset when the cursor fell off the scrollback head', async () => {
    const { spawn, handles } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn, scrollbackBytes: 16 })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    handles[0]!.output.write('0123456789abcdef')
    handles[0]!.output.write('XYZ')
    const result = await handler('read', { workspace: WORKSPACE, id, offset: 0 }, signal) as { value: { delta: string; reset: boolean; offset: number } }
    // The head was dropped by the cap, so offset 0 is below the cut.
    expect(result.value.reset).toBe(true)
    expect(result.value.delta).toContain('XYZ')
    expect(result.value.offset).toBe(3 + result.value.delta.length)
  })

  it('clears the buffer and resets the cursor', async () => {
    const { spawn, handles } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    handles[0]!.output.write('noise')
    const cleared = await handler('clear', { workspace: WORKSPACE, id }, signal)
    expect(cleared).toEqual({ ok: true, value: { offset: 0 } })
    const read = await handler('read', { workspace: WORKSPACE, id, offset: 0 }, signal) as { value: { delta: string } }
    expect(read.value.delta).toBe('')
  })

  it('reports exit state and refuses input after the process died', async () => {
    const { spawn, handles } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    handles[0]!.exitNow(0)
    await new Promise(resolve => setTimeout(resolve, 0))
    const read = await handler('read', { workspace: WORKSPACE, id, offset: 0 }, signal) as { value: { exited: boolean; exitCode: number | null } }
    expect(read.value).toMatchObject({ exited: true, exitCode: 0 })
    const listedAgain = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { running: boolean }[] } }
    expect(listedAgain.value.terminals[0]!.running).toBe(false)
    const sent = await handler('send', { workspace: WORKSPACE, id, data: 'x' }, signal)
    expect(sent).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })
})

describe('terminal close and teardown', () => {
  it('closes a session and drops it from the workspace list', async () => {
    const { spawn, handles } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    const closed = await handler('close', { workspace: WORKSPACE, id }, signal)
    expect(closed).toEqual({ ok: true, value: { closed: true } })
    expect(handles[0]!.terminated).toBe(true)
    const again = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    // The workspace is empty again, so list auto-creates a fresh one.
    expect(again.value.terminals).toHaveLength(1)
    expect(again.value.terminals[0]!.id).not.toBe(id)
  })

  it('rejects unknown sessions', async () => {
    const { spawn } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn })
    const result = await handler('send', { workspace: WORKSPACE, id: 'nope', data: 'x' }, signal)
    expect(result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })

  it('terminates every session on terminateAll', async () => {
    const { spawn, handles } = fakeSpawner()
    const handler = createTerminalHandler({ spawnTerminal: spawn })
    await handler('list', { workspace: WORKSPACE }, signal)
    await handler('list', { workspace: 'D:\\other' }, signal)
    await handler.terminateAll()
    expect(handles.every(state => state.terminated)).toBe(true)
    // The workspace list is empty again afterwards.
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: unknown[] } }
    expect(listed.value.terminals).toHaveLength(1) // auto-created afresh
  })
})
