import type { Socket } from 'bun'

import { TEST_POSTGRES_PORT } from './docker.js'

/** Diagnostic TCP relay only. Never used by production or as adapter transport. */
export type RelayConnection = {
  number: number
  pid: number | null
  ready: number
  down: Socket<RelayConnection>
  up?: Socket<RelayConnection>
  queue: Buffer[]
  wire: Buffer
  dead: boolean
}

export class PruneRelay {
  readonly connections: RelayConnection[] = []
  readonly errors: unknown[] = []
  readonly held: Array<{ connection: RelayConnection; frame: Buffer }> = []
  hold: (tag: string, connection: RelayConnection, frame: Buffer) => boolean = () => false
  readonly #sockets = new Set<Socket<RelayConnection>>()
  readonly #connecting = new Set<Promise<unknown>>()
  #stopped = false
  readonly #listener = Bun.listen<RelayConnection>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open: (down) => {
        this.#sockets.add(down)
        const connection: RelayConnection = {
          number: this.connections.length + 1,
          pid: null,
          ready: 0,
          down,
          queue: [],
          wire: Buffer.alloc(0),
          dead: false,
        }
        down.data = connection
        this.connections.push(connection)
        const work = Bun.connect<RelayConnection>({
          hostname: '127.0.0.1',
          port: TEST_POSTGRES_PORT,
          data: connection,
          socket: {
            open: (up) => {
              this.#sockets.add(up)
              connection.up = up
              if (this.#stopped || connection.dead) {
                up.terminate()
                return
              }
              for (const bytes of connection.queue) up.write(bytes)
              connection.queue.length = 0
            },
            data: (_, bytes) => this.#receive(connection, bytes),
            close: (up) => {
              this.#sockets.delete(up)
              down.end()
            },
            error: (up, error) => {
              this.errors.push(error)
              up.terminate()
              down.terminate()
            },
            connectError: (_, error) => {
              this.errors.push(error)
              down.terminate()
            },
          },
        }).catch((error: unknown) => {
          this.errors.push(error)
        })
        this.#connecting.add(work)
        void work.finally(() => this.#connecting.delete(work))
      },
      data: (down, bytes) => {
        const connection = down.data
        if (connection.dead) return
        if (connection.up) connection.up.write(bytes)
        else connection.queue.push(Buffer.from(bytes))
      },
      close: (down) => {
        this.#sockets.delete(down)
        down.data.dead = true
        down.data.up?.end()
      },
      error: (down, error) => {
        this.errors.push(error)
        down.terminate()
        down.data.up?.terminate()
      },
    },
  })

  get port(): number {
    return this.#listener.port
  }
  get sockets(): number {
    return this.#sockets.size
  }

  #receive(connection: RelayConnection, bytes: Uint8Array): void {
    if (connection.dead) return
    connection.wire = Buffer.concat([connection.wire, bytes])
    while (connection.wire.length >= 5) {
      const size = connection.wire.readUInt32BE(1) + 1
      if (connection.wire.length < size) return
      const frame = Buffer.from(connection.wire.subarray(0, size))
      connection.wire = connection.wire.subarray(size)
      const tag = String.fromCharCode(frame[0]!)
      // Record only the PID, never the server's secret cancellation key.
      if (tag === 'K') connection.pid = frame.readUInt32BE(5)
      if (tag === 'Z') connection.ready++
      if (this.hold(tag, connection, frame)) this.held.push({ connection, frame })
      else connection.down.write(frame)
    }
  }

  flush(): void {
    this.hold = () => false
    for (const { connection, frame } of this.held.splice(0)) {
      if (!connection.dead) connection.down.write(frame)
    }
  }

  cut(connection: RelayConnection): void {
    connection.dead = true
    connection.up?.terminate()
    connection.down.terminate()
  }

  async close(): Promise<void> {
    this.#stopped = true
    this.#listener.stop(true)
    for (const socket of this.#sockets) socket.terminate()
    await Promise.allSettled(this.#connecting)
    const deadline = performance.now() + 2_000
    while (this.#sockets.size) {
      if (performance.now() >= deadline) throw new Error('Diagnostic prune relay sockets remain')
      await Bun.sleep(5)
    }
  }
}
