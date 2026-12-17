#!/usr/bin/env node
/** The program that a person runs. All the work is in [[main.ts]], which the tests call directly. */
import { start } from './main.ts'
import { processEnv } from './modules/shared/_services/process-env.ts'

process.exitCode = await start(process.argv.slice(2), processEnv())
