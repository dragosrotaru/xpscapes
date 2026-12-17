import { parentPort, workerData } from 'node:worker_threads'
import { localSpace } from './space.ts'
parentPort!.postMessage(await localSpace.run(workerData))
