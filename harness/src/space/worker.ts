import { Worker } from 'node:worker_threads'
import type { Space, Result } from './space.ts'

/** One fresh worker per job. The worker runs with the caller's OS privileges. */
export const workerSpace: Space = {
  run(job) {
    return new Promise<Result>((resolve, reject) => {
      const worker = new Worker(new URL('./run.ts', import.meta.url), { workerData: job, env: {}, execArgv: [] })
      const timer = setTimeout(() => {
        reject(Error('The worker time limit expired.'))
        void worker.terminate()
      }, 10000)
      worker.once('error', reject)
      worker.once('message', (reply: Result) => {
        if (reply.manifest !== job.manifest || reply.entry !== job.entry) reject(Error('Unexpected worker result.'))
        else resolve(reply)
      })
      worker.once('exit', () => {
        clearTimeout(timer)
        reject(Error('The worker stopped before returning a result.'))
      })
    })
  },
}
