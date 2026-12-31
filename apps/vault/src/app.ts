import { OwnershipProblem } from './modules/scapes/_services/branch-trust.ts'
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { normalizeVaultNodeOrigin } from './lib/node-url.ts'
import {
  applyCompanionHeaders,
  applyOfflineViewerHeaders,
  readVaultJsonBody,
  ScopeVerificationError,
  sendVaultJson,
  VaultHttpError,
  verifyCompanionRequest,
} from './lib/security.ts'
import { opensshSigner, type SignerAdapter } from './lib/signer.ts'
import { ensurePrivateDir, resolveXpsHome } from './lib/store.ts'
import { injectViewerHandoff } from './lib/viewer-handoff.ts'
import {
  createManagedVaultBackup,
  listManagedVaultBackups,
  verifyManagedVaultBackup,
} from './modules/backup/_services/backup-service.ts'
import { computeMeetPinHash, computeVaultKeyBindingId, encodeMeetUri } from './modules/contacts/_domain/meet-uri.ts'
import { ContactsRepo } from './modules/contacts/_repo/contacts-repo.ts'
import { replaceContactLog } from './modules/contacts/_services/replace-contact-log.ts'
import { ContactsService } from './modules/contacts/_services/contacts-service.ts'
import type { WireLogEntry } from './modules/identity/_domain/identity.ts'
import type { WebAuthnAssertionInput } from './modules/identity/_domain/passkey-recovery.ts'
import { IdentityRepo } from './modules/identity/_repo/identity-repo.ts'
import { IdentityService } from './modules/identity/_services/identity-service.ts'
import { RecoveryService } from './modules/identity/_services/recovery-service.ts'
import type { ReleaseSignature } from '@xpscapes/protocol/release'
import type { OfficialSeedNode } from '@xpscapes/protocol/scope'
import { InboxRepo, type StoredOffer } from './modules/inbox/_repo/inbox-repo.ts'
import { InboxService } from './modules/inbox/_services/inbox-service.ts'
import { NodesRepo } from './modules/nodes/_repo/nodes-repo.ts'
import { NodesService } from './modules/nodes/_services/nodes-service.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { fileActions } from './modules/scapes/_actions/publish-file.ts'
import { validatePublishObjectFormat } from './modules/scapes/_domain/publish.ts'
import { ScapesPublishService } from './modules/scapes/_services/publish-service.ts'
import { isSelection } from '@xpscapes/protocol/node/catalog'
import { ScapesService } from './modules/scapes/_services/scapes-service.ts'
import type { VaultKeyBinding } from './modules/vault/_domain/key-binding.ts'
import { LocalVaultRepo, type SerializedVaultPublicKey } from './modules/vault/_repo/vault-repo.ts'
import { LocalVaultService } from './modules/vault/_services/vault-service.ts'
import type { Signature } from '@xpscapes/protocol/people/records'

export type VaultAppOptions = {
  readonly homeDir?: string
  readonly host?: string
  readonly port?: number
  readonly signer?: SignerAdapter
  readonly scryptN?: number
  readonly launchSecret?: string
  readonly uiDir?: string
  /**
   * Injectable root bootstrap hex strictly for automated tests.
   * Defaults to `ROOT_BOOTSTRAP` from `@xpscapes/protocol/scope` and is never read from any HTTP request.
   */
  readonly rootBootstrapHex?: string | null
  /**
   * Injectable official seed nodes strictly for automated tests.
   * Defaults to `OFFICIAL_SEED_NODES` from `@xpscapes/protocol/scope`.
   */
  readonly officialSeedNodes?: readonly OfficialSeedNode[]
}

export type RunningVaultApp = {
  readonly url: string
  readonly port: number
  readonly homeDir: string
  readonly csrfToken: string
  readonly launchProof?: string
  stop(): Promise<void>
}

const MISSING_VIEWER_MESSAGE =
  'Offline player bundle is not present in this checkout. Run pnpm --dir apps/player viewer or pnpm --dir apps/vault build:daemon.'

function resolveDefaultUiDir(): string {
  const bundledUi = join(import.meta.dirname, 'ui')
  if (existsSync(join(bundledUi, 'index.html'))) {
    return bundledUi
  }
  return join(import.meta.dirname, '..', 'ui')
}

function readOfflineViewerHtml(uiDir: string, allowWorkspaceFallback: boolean): Buffer | null {
  const candidates = [
    join(uiDir, 'viewer.html'),
    ...(allowWorkspaceFallback ? [join(import.meta.dirname, '..', '..', 'player', 'dist', 'viewer.html')] : []),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const raw = readFileSync(candidate, 'utf8')
      return Buffer.from(injectViewerHandoff(raw), 'utf8')
    }
  }
  return null
}

export async function startVaultApp(options: VaultAppOptions = {}): Promise<RunningVaultApp> {
  const homeDir = resolveXpsHome(options.homeDir)
  const requestedHost = (options.host ?? process.env.XPS_VAULT_HOST ?? '127.0.0.1').trim().toLowerCase()
  if (requestedHost !== '127.0.0.1' && requestedHost !== 'localhost') {
    throw new Error(`Vault companion must bind strictly to loopback (127.0.0.1), refusing host "${requestedHost}".`)
  }
  const bindHost = '127.0.0.1'
  const port = options.port ?? Number(process.env.XPS_VAULT_PORT ?? 4191)
  const envUiDir = process.env.XPS_VAULT_UI_DIR?.trim() || undefined
  const uiDir = options.uiDir ?? envUiDir ?? resolveDefaultUiDir()
  const allowViewerWorkspaceFallback = options.uiDir === undefined && envUiDir === undefined
  const launchSecret = options.launchSecret ?? process.env.XPS_VAULT_LAUNCH_SECRET
  const signer = options.signer ?? opensshSigner
  const csrfToken = randomBytes(32).toString('hex')
  let launchProof: string | undefined

  ensurePrivateDir(homeDir)

  const identityRepo = new IdentityRepo(homeDir)
  const identityService = new IdentityService({ repo: identityRepo, signer })
  const contactsRepo = new ContactsRepo(homeDir)
  const recoveryService = new RecoveryService({
    identity: identityService,
    identityRepo,
    contactsRepo,
    signer,
  })
  const contactsService = new ContactsService({ repo: contactsRepo, identity: identityService })
  const inboxRepo = new InboxRepo(homeDir)
  const inboxService = new InboxService({ repo: inboxRepo, contacts: contactsRepo })
  const checkpointsRepo = new CheckpointsRepo(homeDir)
  const scapesService = new ScapesService(
    checkpointsRepo,
    options.rootBootstrapHex !== undefined ? { rootBootstrapHex: options.rootBootstrapHex } : {},
  )
  const scapesPublishService = new ScapesPublishService({
    homeDir,
    identity: identityService,
    checkpoints: checkpointsRepo,
    signer,
  })
  const nodesRepo = new NodesRepo(homeDir)
  const nodesService = new NodesService({
    repo: nodesRepo,
    checkpoints: checkpointsRepo,
    ...(options.rootBootstrapHex !== undefined ? { rootBootstrapHex: options.rootBootstrapHex } : {}),
    ...(options.officialSeedNodes !== undefined ? { officialSeedNodes: options.officialSeedNodes } : {}),
  })
  const vaultRepo = new LocalVaultRepo(homeDir)
  vaultRepo.clearSessionFile()
  const vaultService = new LocalVaultService({
    repo: vaultRepo,
    identity: identityService,
    contacts: contactsRepo,
    scryptN: options.scryptN,
  })

  const publishFile = fileActions(scapesPublishService)
  const indexTemplate = readFileSync(join(uiDir, 'index.html'), 'utf8')
  const stylesCss = readFileSync(join(uiDir, 'styles.css'))
  const qrJs = readFileSync(join(uiDir, 'qr.js'))
  const appJs = readFileSync(join(uiDir, 'app.js'))

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applyCompanionHeaders(res)

    if (!verifyCompanionRequest(req, csrfToken)) {
      sendVaultJson(res, 403, { error: 'Forbidden: invalid local Host, Origin, Sec-Fetch-Site, or X-XP-Token.' })
      return
    }

    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname

    // Static companion UI assets (strict CSP, zero inline script/style)
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = Buffer.from(indexTemplate.replace('__XP_CSRF_TOKEN__', csrfToken), 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': html.byteLength,
        'Cache-Control': 'no-store',
      })
      res.end(html)
      return
    }
    if (req.method === 'GET' && pathname === '/styles.css') {
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Content-Length': stylesCss.byteLength,
        'Cache-Control': 'no-store',
      })
      res.end(stylesCss)
      return
    }
    if (req.method === 'GET' && pathname === '/qr.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': qrJs.byteLength,
        'Cache-Control': 'no-store',
      })
      res.end(qrJs)
      return
    }
    if (req.method === 'GET' && pathname === '/app.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': appJs.byteLength,
        'Cache-Control': 'no-store',
      })
      res.end(appJs)
      return
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/viewer.html') {
      const viewerHtml = readOfflineViewerHtml(uiDir, allowViewerWorkspaceFallback)
      if (!viewerHtml) {
        const missing = Buffer.from(`${MISSING_VIEWER_MESSAGE}\n`, 'utf8')
        res.writeHead(404, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': missing.byteLength,
          'Cache-Control': 'no-store',
        })
        res.end(req.method === 'HEAD' ? undefined : missing)
        return
      }
      applyOfflineViewerHeaders(res)
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': viewerHtml.byteLength,
      })
      res.end(req.method === 'HEAD' ? undefined : viewerHtml)
      return
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      sendVaultJson(res, 200, {
        ok: true,
        app: 'xpscapes-vault@1',
        homeDir,
        ...(launchProof ? { launchProof } : {}),
      })
      return
    }

    // Identity endpoints
    if (req.method === 'GET' && pathname === '/api/identity') {
      sendVaultJson(res, 200, await identityService.status())
      return
    }
    if (req.method === 'GET' && pathname === '/api/identity/card') {
      const loaded = await identityService.loadVerified()
      const status = await identityService.status()
      const vaultStatus = vaultService.status()
      const vaultKeyBinding = await vaultService.readValidKeyBinding()
      sendVaultJson(res, 200, {
        version: 1,
        displayName: status.config.displayName ?? null,
        person: status.person,
        head: status.head,
        log: loaded?.wire ?? [],
        vaultPublicKey: vaultStatus.publicKey,
        vaultKeyBinding,
      })
      return
    }
    if (req.method === 'POST' && pathname === '/api/identity/card/sign') {
      const loaded = await identityService.loadVerified()
      const status = await identityService.status()
      const vaultStatus = vaultService.status()
      const vaultKeyBinding = await vaultService.ensureSignedKeyBinding()
      sendVaultJson(res, 200, {
        version: 1,
        displayName: status.config.displayName ?? null,
        person: status.person,
        head: status.head,
        log: loaded?.wire ?? [],
        vaultPublicKey: vaultStatus.publicKey,
        vaultKeyBinding,
      })
      return
    }
    if (req.method === 'GET' && pathname === '/api/identity/meet-uri') {
      const loaded = await identityService.loadVerified()
      if (!loaded) {
        throw new VaultHttpError(400, 'Initialize or import your identity before generating a Meet URI.')
      }
      const status = await identityService.status()
      const requestedNode = url.searchParams.get('nodeUrl')?.trim() || status.config.defaultNode?.trim() || ''
      if (!requestedNode) {
        throw new VaultHttpError(
          400,
          'Configure a Default Node Address (or register your key log on a node) before generating a Meet URI.',
        )
      }
      const nodeOrigin = normalizeVaultNodeOrigin(requestedNode)
      const vaultKeyBinding = await vaultService.readValidKeyBinding()
      const vaultPublicKey = vaultKeyBinding ? vaultService.status().publicKey : null
      const vaultKeyId = vaultKeyBinding && vaultPublicKey ? vaultPublicKey.id : null
      const bindingId = vaultKeyBinding && vaultPublicKey ? computeVaultKeyBindingId(vaultKeyBinding) : null
      const displayName = status.config.displayName?.trim() || null
      const pinHash = computeMeetPinHash({
        person: loaded.state.person,
        head: loaded.state.head,
        vaultKeyId,
        bindingId,
      })
      const uri = encodeMeetUri({
        person: loaded.state.person,
        pinHash,
        nodeOrigin,
        displayName,
      })
      sendVaultJson(res, 200, {
        uri,
        person: loaded.state.person,
        head: loaded.state.head,
        pinHash,
        nodeOrigin,
        displayName,
        vaultKeyId,
        bindingId,
      })
      return
    }
    if (req.method === 'GET' && pathname === '/api/doctor') {
      sendVaultJson(res, 200, identityService.doctor())
      return
    }
    if (req.method === 'POST' && pathname === '/api/identity/import') {
      const body = await readVaultJsonBody(req)
      const status = await identityService.saveIdentity({
        log: body.log as WireLogEntry[],
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        defaultNode: typeof body.defaultNode === 'string' ? body.defaultNode : undefined,
        primaryKeyPath: typeof body.primaryKeyPath === 'string' ? body.primaryKeyPath : undefined,
        backupKeyPath: typeof body.backupKeyPath === 'string' ? body.backupKeyPath : undefined,
        pqKeyPath: typeof body.pqKeyPath === 'string' ? body.pqKeyPath : undefined,
      })
      sendVaultJson(res, 200, status)
      return
    }
    if (req.method === 'POST' && pathname === '/api/identity/config') {
      const body = await readVaultJsonBody(req)
      const status = await identityService.updateConfig({
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        defaultNode: typeof body.defaultNode === 'string' ? body.defaultNode : undefined,
        primaryKeyPath: typeof body.primaryKeyPath === 'string' ? body.primaryKeyPath : undefined,
        backupKeyPath: typeof body.backupKeyPath === 'string' ? body.backupKeyPath : undefined,
        pqKeyPath: typeof body.pqKeyPath === 'string' ? body.pqKeyPath : undefined,
      })
      sendVaultJson(res, 200, status)
      return
    }
    if (req.method === 'POST' && pathname === '/api/identity/register-node') {
      const body = await readVaultJsonBody(req)
      if (typeof body.nodeUrl !== 'string' || !body.nodeUrl.trim()) {
        throw new VaultHttpError(400, 'Provide nodeUrl.')
      }
      const vaultKeyBinding = await vaultService.readValidKeyBinding()
      sendVaultJson(res, 200, await identityService.registerOnNode(body.nodeUrl.trim(), vaultKeyBinding ?? undefined))
      return
    }
    if (req.method === 'POST' && pathname === '/api/identity/passkey/prepare') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(
        res,
        200,
        await recoveryService.preparePasskey({
          publicKeyLine: typeof body.publicKeyLine === 'string' ? body.publicKeyLine : undefined,
          publicKeyRawBase64: typeof body.publicKeyRawBase64 === 'string' ? body.publicKeyRawBase64 : undefined,
          rpId: typeof body.rpId === 'string' ? body.rpId : undefined,
          guardians:
            body.guardians && typeof body.guardians === 'object'
              ? (body.guardians as { threshold: number; members: string[] })
              : undefined,
          recoveryPublicKeys: Array.isArray(body.recoveryPublicKeys)
            ? (body.recoveryPublicKeys as string[])
            : undefined,
        }),
      )
      return
    }
    if (req.method === 'POST' && pathname === '/api/identity/passkey/create') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(
        res,
        200,
        await recoveryService.createPasskey({
          entryBytesBase64: String(body.entryBytesBase64 ?? ''),
          signature: typeof body.signature === 'string' ? body.signature : undefined,
          assertion:
            body.assertion && typeof body.assertion === 'object'
              ? (body.assertion as WebAuthnAssertionInput)
              : undefined,
          authenticatorDataBase64:
            typeof body.authenticatorDataBase64 === 'string' ? body.authenticatorDataBase64 : undefined,
          clientDataJsonBase64: typeof body.clientDataJsonBase64 === 'string' ? body.clientDataJsonBase64 : undefined,
          signatureDerBase64: typeof body.signatureDerBase64 === 'string' ? body.signatureDerBase64 : undefined,
          origin: typeof body.origin === 'string' ? body.origin : undefined,
          publicKeyLine: typeof body.publicKeyLine === 'string' ? body.publicKeyLine : undefined,
          displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
          defaultNode: typeof body.defaultNode === 'string' ? body.defaultNode : undefined,
          credentialIdBase64Url:
            typeof body.credentialIdBase64Url === 'string' ? body.credentialIdBase64Url : undefined,
        }),
      )
      return
    }
    if (req.method === 'POST' && pathname === '/api/identity/recovery/draft') {
      const body = await readVaultJsonBody(req, 2 * 1024 * 1024)
      sendVaultJson(
        res,
        200,
        await recoveryService.draftRecovery({
          log: Array.isArray(body.log) ? (body.log as WireLogEntry[]) : [],
          newDevicePublicKeyLines: Array.isArray(body.newDevicePublicKeyLines)
            ? (body.newDevicePublicKeyLines as string[])
            : [],
          guardianPersons: Array.isArray(body.guardianPersons) ? (body.guardianPersons as string[]) : [],
          recoveryPublicKeys: Array.isArray(body.recoveryPublicKeys)
            ? (body.recoveryPublicKeys as string[])
            : undefined,
          deviceSignatures: Array.isArray(body.deviceSignatures) ? (body.deviceSignatures as string[]) : undefined,
          assertions: Array.isArray(body.assertions) ? (body.assertions as WebAuthnAssertionInput[]) : undefined,
          newDeviceKeyPaths: Array.isArray(body.newDeviceKeyPaths) ? (body.newDeviceKeyPaths as string[]) : undefined,
        }),
      )
      return
    }
    if (req.method === 'POST' && pathname === '/api/identity/recovery/approve') {
      const body = await readVaultJsonBody(req, 2 * 1024 * 1024)
      sendVaultJson(res, 200, await recoveryService.approveRecovery({ request: body.request ?? body }))
      return
    }
    if (req.method === 'POST' && pathname === '/api/identity/recovery/finish') {
      const body = await readVaultJsonBody(req, 2 * 1024 * 1024)
      sendVaultJson(
        res,
        200,
        await recoveryService.finishRecovery({
          request: body.request,
          approvals: Array.isArray(body.approvals) ? body.approvals : [],
          deviceSignatures: Array.isArray(body.deviceSignatures) ? (body.deviceSignatures as string[]) : undefined,
          assertions: Array.isArray(body.assertions) ? (body.assertions as WebAuthnAssertionInput[]) : undefined,
          save: Boolean(body.save),
          displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
          defaultNode: typeof body.defaultNode === 'string' ? body.defaultNode : undefined,
          primaryKeyPath: typeof body.primaryKeyPath === 'string' ? body.primaryKeyPath : undefined,
          backupKeyPath: typeof body.backupKeyPath === 'string' ? body.backupKeyPath : undefined,
          pqKeyPath: typeof body.pqKeyPath === 'string' ? body.pqKeyPath : undefined,
          credentialIdBase64Url:
            typeof body.credentialIdBase64Url === 'string' ? body.credentialIdBase64Url : undefined,
        }),
      )
      return
    }

    // Contacts, in-person meetings, and mutual 2-hop discovery
    if (req.method === 'GET' && pathname === '/api/contacts') {
      sendVaultJson(res, 200, await contactsService.listAll())
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts') {
      const body = await readVaultJsonBody(req)
      const contact = await contactsService.importContact({
        displayName: String(body.displayName ?? ''),
        log: body.log as WireLogEntry[],
        trustNote: typeof body.trustNote === 'string' ? body.trustNote : undefined,
        vaultPublicKey: body.vaultPublicKey as SerializedVaultPublicKey | undefined,
        vaultKeyBinding: body.vaultKeyBinding as VaultKeyBinding | undefined,
        confirmKeyChange: Boolean(body.confirmKeyChange),
      })
      sendVaultJson(res, 201, contact)
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/import-card') {
      const body = await readVaultJsonBody(req)
      const card = (body.card && typeof body.card === 'object' ? body.card : body) as {
        displayName?: string | null
        person?: string | null
        log?: WireLogEntry[]
        vaultPublicKey?: SerializedVaultPublicKey
        vaultKeyBinding?: VaultKeyBinding
      }
      const contact = await contactsService.importContactCard({
        card,
        displayName: typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName : undefined,
        trustNote: typeof body.trustNote === 'string' ? body.trustNote : undefined,
        confirmKeyChange: Boolean(body.confirmKeyChange),
      })
      sendVaultJson(res, 201, contact)
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/inspect-meet-uri') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(res, 200, await contactsService.inspectMeetUri(String(body.uri ?? '')))
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/import-meet-uri') {
      const body = await readVaultJsonBody(req)
      const imported = await contactsService.importMeetUri({
        uri: String(body.uri ?? ''),
        displayName: typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName : undefined,
        confirmKeyChange: Boolean(body.confirmKeyChange),
        confirmed: typeof body.confirmed === 'boolean' ? body.confirmed : undefined,
      })
      sendVaultJson(res, 201, imported)
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/encode-receipt-uri') {
      const body = await readVaultJsonBody(req)
      const kind = body.kind === 'met' || body.kind === 'discovery' || body.kind === 'withdraw' ? body.kind : null
      if (!kind) {
        throw new VaultHttpError(400, 'Provide kind: "met", "discovery", or "withdraw".')
      }
      sendVaultJson(
        res,
        200,
        contactsService.encodeReceiptUri({
          kind,
          id: typeof body.id === 'string' ? body.id : undefined,
          bytesBase64: typeof body.bytesBase64 === 'string' ? body.bytesBase64 : undefined,
          signer: body.signer as Signature | undefined,
        }),
      )
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/fetch-node') {
      const body = await readVaultJsonBody(req)
      const contact = await contactsService.fetchContactFromNode(
        String(body.nodeUrl ?? ''),
        String(body.person ?? ''),
        String(body.displayName ?? ''),
        { confirmKeyChange: Boolean(body.confirmKeyChange) },
      )
      sendVaultJson(res, 201, contact)
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/replace-log') {
      const body = await readVaultJsonBody(req, 2 * 1024 * 1024)
      sendVaultJson(res, 200, await replaceContactLog(homeDir, body))
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/refresh-node') {
      const body = await readVaultJsonBody(req)
      const refreshed = await contactsService.refreshContactFromNode(
        String(body.nodeUrl ?? ''),
        String(body.person ?? ''),
        { confirmKeyChange: Boolean(body.confirmKeyChange) },
      )
      sendVaultJson(res, 200, refreshed)
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/met') {
      const body = await readVaultJsonBody(req)
      const record = await contactsService.issueMet({
        subject: String(body.subject ?? ''),
        channel: body.channel === 'online' ? 'online' : 'in-person',
        days: typeof body.days === 'number' ? body.days : undefined,
      })
      sendVaultJson(res, 201, record)
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/met/import') {
      const body = await readVaultJsonBody(req)
      const record = await contactsService.importMet({
        bytesBase64: String(body.bytesBase64 ?? ''),
        signer: body.signer as Signature,
      })
      sendVaultJson(res, 201, record)
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/withdraw') {
      const body = await readVaultJsonBody(req)
      const metIds = Array.isArray(body.metIds) ? body.metIds.map(String) : []
      sendVaultJson(res, 201, await contactsService.issueWithdraw({ metIds }))
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/withdraw/import') {
      const body = await readVaultJsonBody(req)
      const record = await contactsService.importWithdraw({
        bytesBase64: String(body.bytesBase64 ?? ''),
        signer: body.signer as Signature,
      })
      sendVaultJson(res, 201, record)
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/discovery/preview') {
      const body = await readVaultJsonBody(req)
      const exclude = Array.isArray(body.exclude) ? body.exclude.map(String) : []
      sendVaultJson(res, 200, await contactsService.previewDiscovery(String(body.peer ?? ''), exclude))
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/discovery') {
      const body = await readVaultJsonBody(req)
      const exclude = Array.isArray(body.exclude) ? body.exclude.map(String) : []
      const record = await contactsService.issueDiscovery({
        peer: String(body.peer ?? ''),
        exclude,
        days: typeof body.days === 'number' ? body.days : undefined,
      })
      sendVaultJson(res, 201, record)
      return
    }
    if (req.method === 'POST' && pathname === '/api/contacts/discovery/import') {
      const body = await readVaultJsonBody(req)
      const record = await contactsService.importDiscovery({
        bytesBase64: String(body.bytesBase64 ?? ''),
        signer: body.signer as Signature,
      })
      sendVaultJson(res, 201, record)
      return
    }

    // Local attention inbox (zero telemetry)
    if (req.method === 'GET' && pathname === '/api/inbox') {
      sendVaultJson(res, 200, inboxService.view())
      return
    }
    if (req.method === 'POST' && pathname === '/api/inbox/offers') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(res, 201, inboxService.addOffer(body as unknown as StoredOffer))
      return
    }
    if (req.method === 'POST' && pathname === '/api/inbox/pull-node') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(res, 200, await inboxService.pullFromNode(String(body.nodeUrl ?? '')))
      return
    }
    if (req.method === 'POST' && pathname === '/api/inbox/mute') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(
        res,
        200,
        inboxService.mute({
          author: typeof body.author === 'string' ? body.author : undefined,
          route: typeof body.route === 'string' ? body.route : undefined,
          topic: typeof body.topic === 'string' ? body.topic : undefined,
        }),
      )
      return
    }
    if (req.method === 'POST' && pathname === '/api/inbox/venues/subscribe') {
      const body = await readVaultJsonBody(req)
      const curatorLog = Array.isArray(body.curatorLog) ? (body.curatorLog as WireLogEntry[]) : undefined
      const nodeUrl = typeof body.nodeUrl === 'string' ? body.nodeUrl : undefined
      const entry = Array.isArray(body.statements)
        ? await inboxService.subscribeVenueChain({
            statements: body.statements,
            curatorLog,
            nodeUrl,
          })
        : await inboxService.subscribeVenue({
            statement: body.statement ?? body,
            curatorLog,
            nodeUrl,
          })
      sendVaultJson(res, 201, entry)
      return
    }
    if (req.method === 'POST' && pathname === '/api/inbox/venues/pull-node') {
      const body = await readVaultJsonBody(req)
      if (body.cursor !== undefined && typeof body.cursor !== 'string')
        throw new VaultHttpError(400, 'Invalid venue cursor.')
      sendVaultJson(res, 200, await inboxService.pullVenuesFromNode(String(body.nodeUrl ?? ''), undefined, body.cursor))
      return
    }
    if (req.method === 'POST' && pathname === '/api/inbox/venues/preference') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(
        res,
        200,
        inboxService.setVenuePreference({
          venue: String(body.venue ?? ''),
          muted: typeof body.muted === 'boolean' ? body.muted : undefined,
          attenuation: typeof body.attenuation === 'number' ? body.attenuation : undefined,
        }),
      )
      return
    }

    // Multi-node pool, signed Node Registry, and Hedged Parallel K=3 failover
    if (req.method === 'GET' && pathname === '/api/nodes') {
      sendVaultJson(res, 200, await nodesService.status())
      return
    }
    if (req.method === 'POST' && pathname === '/api/nodes/official/sync') {
      sendVaultJson(res, 200, await nodesService.syncOfficialNetwork())
      return
    }
    if (req.method === 'POST' && pathname === '/api/nodes/personal') {
      const body = await readVaultJsonBody(req)
      const urls = Array.isArray(body.urls) ? body.urls.map(String) : []
      sendVaultJson(res, 200, await nodesService.setPersonalNodes(urls))
      return
    }
    if (req.method === 'POST' && pathname === '/api/nodes/registry') {
      // Never read root, bootstrap, policy, or trust from the HTTP request body.
      const body = await readVaultJsonBody(req, 4 * 1024 * 1024)
      if (body.evidence !== undefined && typeof body.evidence !== 'string') {
        throw new VaultHttpError(400, 'evidence must be a JSON string.')
      }
      const evidence = typeof body.evidence === 'string' ? body.evidence : undefined
      const hasRelease = body.packageBase64 !== undefined || body.proof !== undefined
      if (!hasRelease && evidence !== undefined) {
        const status = await nodesService.refreshRegistryEvidence(evidence)
        sendVaultJson(res, 200, status)
        return
      }
      const proof = body.proof as { bytes?: unknown; signatures?: unknown } | undefined
      if (
        typeof body.packageBase64 !== 'string' ||
        !body.packageBase64.length ||
        !proof ||
        typeof proof !== 'object' ||
        Array.isArray(proof) ||
        typeof proof.bytes !== 'string' ||
        !proof.bytes.length ||
        !Array.isArray(proof.signatures)
      ) {
        throw new VaultHttpError(
          400,
          'Provide { packageBase64, proof: { bytes, signatures }, evidence? } or { evidence }.',
        )
      }
      let later: string[] | undefined
      if (body.later !== undefined) {
        if (!Array.isArray(body.later) || !body.later.every((item) => typeof item === 'string')) {
          throw new VaultHttpError(400, 'later must be an array of proof JSON strings.')
        }
        later = body.later
      }
      const status = await nodesService.importSignedRegistryRelease({
        packageBase64: body.packageBase64,
        proof: { bytes: proof.bytes, signatures: proof.signatures as ReleaseSignature[] },
        ...(evidence !== undefined ? { evidence } : {}),
        ...(later !== undefined ? { later } : {}),
      })
      sendVaultJson(res, 201, status)
      return
    }
    if (req.method === 'POST' && pathname === '/api/nodes/probe') {
      const body = await readVaultJsonBody(req)
      const extra = typeof body.nodeUrl === 'string' && body.nodeUrl.trim() ? body.nodeUrl.trim() : undefined
      sendVaultJson(res, 200, await nodesService.probeNodes(extra))
      return
    }
    if (req.method === 'POST' && pathname === '/api/nodes/catalog') {
      const body = await readVaultJsonBody(req)
      const extra = typeof body.nodeUrl === 'string' && body.nodeUrl.trim() ? body.nodeUrl.trim() : undefined
      sendVaultJson(res, 200, await nodesService.browseCatalogFailover(extra))
      return
    }
    if (req.method === 'POST' && pathname === '/api/nodes/resolve-expression') {
      const body = await readVaultJsonBody(req)
      const extra = typeof body.nodeUrl === 'string' && body.nodeUrl.trim() ? body.nodeUrl.trim() : undefined
      sendVaultJson(res, 200, await nodesService.resolvePublicExpression(String(body.id ?? ''), extra))
      return
    }
    if (req.method === 'POST' && pathname === '/api/nodes/check-repo') {
      const body = await readVaultJsonBody(req)
      const extra = typeof body.nodeUrl === 'string' && body.nodeUrl.trim() ? body.nodeUrl.trim() : undefined
      const branch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined
      sendVaultJson(
        res,
        200,
        await nodesService.checkRepoEquivocation(String(body.repo ?? ''), { branch, extraNodeUrl: extra }),
      )
      return
    }

    // Scapes checkpoints, 1-click Option A publish, & verified remote release inspection
    if (req.method === 'GET' && pathname === '/api/scapes/checkpoints') {
      sendVaultJson(res, 200, { checkpoints: scapesService.listCheckpoints() })
      return
    }
    if (req.method === 'GET' && pathname === '/api/scapes/published') {
      const projects = scapesPublishService.listPublishedProjects().map((project) => {
        try {
          const checkpoint = checkpointsRepo.get(project.project, project.releaseBranch)
          if (checkpoint && checkpoint.id.startsWith('stmt1:') && checkpoint.manifest.startsWith('sha256:')) {
            const origin = normalizeVaultNodeOrigin(project.nodeUrl)
            const repoSlug = encodeURIComponent(project.repo)
            const releaseHex = checkpoint.id.slice('stmt1:'.length)
            return {
              ...project,
              sequence: checkpoint.sequence,
              releaseId: checkpoint.id,
              manifest: checkpoint.manifest,
              scapeUrl: `${origin}/api/v1/repos/${repoSlug}/scapes/${releaseHex}.scape`,
              proofUrl: `${origin}/api/v1/repos/${repoSlug}/proofs/${releaseHex}.proof.json`,
              trustUrl: `${origin}/api/v1/repos/${repoSlug}/trust/${releaseHex}.trust.json`,
            }
          }
        } catch {
          // Leave project unplayable if its saved checkpoint or nodeUrl cannot be resolved safely.
        }
        return project
      })
      sendVaultJson(res, 200, { projects })
      return
    }
    if (req.method === 'POST' && pathname === '/api/scapes/review-package') {
      sendVaultJson(res, 200, await publishFile(req, 'review'))
      return
    }
    if (req.method === 'POST' && pathname === '/api/scapes/publish') {
      if (req.headers['content-type'] === 'application/octet-stream') {
        sendVaultJson(res, 201, await publishFile(req, 'publish'))
        return
      }
      const body = await readVaultJsonBody(req, 64 * 1024 * 1024)
      const objectFormat = validatePublishObjectFormat(body.objectFormat)
      if (body.pqKeyPassphrase !== undefined && typeof body.pqKeyPassphrase !== 'string') {
        throw new VaultHttpError(400, 'pqKeyPassphrase must be a string.')
      }
      const pqKeyPassphrase = typeof body.pqKeyPassphrase === 'string' ? body.pqKeyPassphrase : undefined
      let signingKeyPaths: string[] | undefined
      if (body.signingKeyPaths !== undefined) {
        if (
          !Array.isArray(body.signingKeyPaths) ||
          body.signingKeyPaths.length > 16 ||
          !body.signingKeyPaths.every((p) => typeof p === 'string' && p.trim().length > 0 && !/[\0\r\n]/.test(p))
        ) {
          throw new VaultHttpError(400, 'signingKeyPaths must be an array of valid key file paths.')
        }
        signingKeyPaths = body.signingKeyPaths.map((p) => p.trim())
      }
      const result = await scapesPublishService.publish({
        repoName: String(body.repoName ?? ''),
        nodeUrl: String(body.nodeUrl ?? ''),
        packageBase64:
          typeof body.packageBase64 === 'string' && body.packageBase64.trim() ? body.packageBase64.trim() : undefined,
        folderPath: typeof body.folderPath === 'string' && body.folderPath.trim() ? body.folderPath.trim() : undefined,
        branch: typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined,
        gitSignKeyPath:
          typeof body.gitSignKeyPath === 'string' && body.gitSignKeyPath.trim()
            ? body.gitSignKeyPath.trim()
            : undefined,
        ...(signingKeyPaths !== undefined ? { signingKeyPaths } : {}),
        ...(pqKeyPassphrase !== undefined ? { pqKeyPassphrase } : {}),
        ...(objectFormat !== undefined ? { objectFormat } : {}),
      })
      sendVaultJson(res, 201, result)
      return
    }
    if (req.method === 'POST' && pathname === '/api/scapes/catalog') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(res, 200, await scapesService.browseNodeCatalog(String(body.nodeUrl ?? '')))
      return
    }
    if (req.method === 'POST' && pathname === '/api/scapes/expressions') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(
        res,
        200,
        await scapesService.browseNodeExpressions(
          String(body.nodeUrl ?? ''),
          typeof body.repo === 'string' && body.repo.trim() ? body.repo.trim() : undefined,
        ),
      )
      return
    }
    if (req.method === 'POST' && pathname === '/api/scapes/export-trust') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(
        res,
        200,
        await scapesService.exportPortableTrust({
          project: String(body.project ?? ''),
          branch: String(body.branch ?? ''),
          policy: (body.policy as Record<string, unknown>) ?? {},
          logs: Array.isArray(body.logs) ? body.logs : [],
          changes: Array.isArray(body.changes) ? body.changes : [],
          ...(Object.hasOwn(body, 'root') ? { root: body.root } : {}),
          ...(Object.hasOwn(body, 'heads') ? { heads: body.heads } : {}),
        }),
      )
      return
    }
    if (
      req.method === 'POST' &&
      (pathname === '/api/scapes/verify-remote' ||
        pathname === '/api/scapes/follow' ||
        pathname === '/api/scapes/reset')
    ) {
      const body = await readVaultJsonBody(req)
      let laterProofUrls: string[] | undefined
      if (body.laterProofUrls !== undefined) {
        if (!Array.isArray(body.laterProofUrls) || !body.laterProofUrls.every((u) => typeof u === 'string')) {
          throw new VaultHttpError(400, 'laterProofUrls must be an array of URL strings.')
        }
        laterProofUrls = body.laterProofUrls
      }
      let laterProofs: string[] | undefined
      if (body.laterProofs !== undefined) {
        if (!Array.isArray(body.laterProofs) || !body.laterProofs.every((p) => typeof p === 'string')) {
          throw new VaultHttpError(400, 'laterProofs must be an array of proof JSON strings.')
        }
        laterProofs = body.laterProofs
      }
      if (body.expected !== undefined && !isSelection(body.expected))
        throw new VaultHttpError(400, 'Invalid catalog selection.')
      if (body.accept !== undefined && typeof body.accept !== 'boolean')
        throw new VaultHttpError(400, 'Accept must be true or false.')
      if (body.first !== undefined && typeof body.first !== 'string')
        throw new VaultHttpError(400, 'Invalid first policy.')
      if (body.evidence !== undefined && typeof body.evidence !== 'string')
        throw new VaultHttpError(400, 'evidence must be a JSON string.')
      const input = {
        first: body.first,
        expected: body.expected,
        scapeUrl: String(body.scapeUrl ?? ''),
        proofUrl: String(body.proofUrl ?? ''),
        trustUrl: String(body.trustUrl ?? ''),
        accept: body.accept,
        ...(body.evidence !== undefined ? { evidence: body.evidence } : {}),
        ...(laterProofUrls !== undefined ? { laterProofUrls } : {}),
        ...(laterProofs !== undefined ? { laterProofs } : {}),
      }
      const result =
        pathname === '/api/scapes/reset'
          ? await scapesService.reset(input, body.confirm, body.review)
          : pathname === '/api/scapes/follow'
            ? await scapesService.follow(input, typeof body.choice === 'string' ? body.choice : '')
            : await scapesService.verifyRemoteRelease(input)
      sendVaultJson(res, 200, result)
      return
    }
    if (req.method === 'POST' && pathname === '/api/scapes/play-package') {
      const body = await readVaultJsonBody(req)
      let laterProofUrls: string[] | undefined
      if (body.laterProofUrls !== undefined) {
        if (!Array.isArray(body.laterProofUrls) || !body.laterProofUrls.every((u) => typeof u === 'string')) {
          throw new VaultHttpError(400, 'laterProofUrls must be an array of URL strings.')
        }
        laterProofUrls = body.laterProofUrls
      }
      let laterProofs: string[] | undefined
      if (body.laterProofs !== undefined) {
        if (!Array.isArray(body.laterProofs) || !body.laterProofs.every((p) => typeof p === 'string')) {
          throw new VaultHttpError(400, 'laterProofs must be an array of proof JSON strings.')
        }
        laterProofs = body.laterProofs
      }
      if (body.expected !== undefined && !isSelection(body.expected)) {
        throw new VaultHttpError(400, 'Invalid catalog selection.')
      }
      if (body.first !== undefined && typeof body.first !== 'string') {
        throw new VaultHttpError(400, 'Invalid first policy.')
      }
      if (body.evidence !== undefined && typeof body.evidence !== 'string') {
        throw new VaultHttpError(400, 'evidence must be a JSON string.')
      }
      const result = await scapesService.fetchVerifiedForPlay({
        first: body.first,
        expected: body.expected,
        scapeUrl: String(body.scapeUrl ?? ''),
        proofUrl: String(body.proofUrl ?? ''),
        trustUrl: String(body.trustUrl ?? ''),
        ...(body.evidence !== undefined ? { evidence: body.evidence } : {}),
        ...(laterProofUrls !== undefined ? { laterProofUrls } : {}),
        ...(laterProofs !== undefined ? { laterProofs } : {}),
      })
      sendVaultJson(res, 200, result)
      return
    }

    // Hybrid ML-KEM-1024 + X25519 private vault (starts locked; privileged routes require X-XP-Vault-Session)
    const vaultSessionHeader =
      typeof req.headers['x-xp-vault-session'] === 'string' ? req.headers['x-xp-vault-session'] : undefined

    if (req.method === 'GET' && pathname === '/api/vault') {
      sendVaultJson(res, 200, vaultService.status())
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/setup') {
      const body = await readVaultJsonBody(req)
      const result = vaultService.setup({
        primarySecret: String(body.primarySecret ?? ''),
        recoverySecret: String(body.recoverySecret ?? ''),
        primaryLabel: typeof body.primaryLabel === 'string' ? body.primaryLabel : undefined,
        recoveryLabel: typeof body.recoveryLabel === 'string' ? body.recoveryLabel : undefined,
      })
      sendVaultJson(res, 201, result)
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/unlock') {
      const body = await readVaultJsonBody(req)
      const result = vaultService.unlock({ secret: String(body.secret ?? '') })
      sendVaultJson(res, 200, result)
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/lock') {
      vaultService.verifySession(vaultSessionHeader)
      sendVaultJson(res, 200, vaultService.lock())
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/wraps/add') {
      vaultService.verifySession(vaultSessionHeader)
      const body = await readVaultJsonBody(req)
      const kind = body.kind === 'primary' || body.kind === 'recovery' ? body.kind : 'device'
      sendVaultJson(
        res,
        201,
        vaultService.addWrap({
          currentSecret: String(body.currentSecret ?? ''),
          secret: String(body.secret ?? ''),
          kind,
          label: typeof body.label === 'string' ? body.label : undefined,
        }),
      )
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/wraps/remove') {
      vaultService.verifySession(vaultSessionHeader)
      const body = await readVaultJsonBody(req)
      sendVaultJson(
        res,
        200,
        vaultService.removeWrap({
          currentSecret: String(body.currentSecret ?? ''),
          wrapId: String(body.wrapId ?? ''),
        }),
      )
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/upgrade-wrap') {
      vaultService.verifySession(vaultSessionHeader)
      const body = await readVaultJsonBody(req)
      const currentSecret =
        typeof body.currentSecret === 'string' && body.currentSecret.length > 0
          ? body.currentSecret
          : typeof body.secret === 'string'
            ? body.secret
            : ''
      sendVaultJson(res, 200, vaultService.upgradeWrap({ currentSecret }))
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/rotate-key') {
      vaultService.verifySession(vaultSessionHeader)
      const body = await readVaultJsonBody(req)
      sendVaultJson(res, 200, vaultService.rotateKeyPair({ currentSecret: String(body.currentSecret ?? '') }))
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/seal') {
      vaultService.verifySession(vaultSessionHeader)
      const body = await readVaultJsonBody(req)
      const item = vaultService.seal({
        label: String(body.label ?? ''),
        scope: typeof body.scope === 'string' ? body.scope : undefined,
        plaintextText: typeof body.plaintextText === 'string' ? body.plaintextText : undefined,
        plaintextBase64: typeof body.plaintextBase64 === 'string' ? body.plaintextBase64 : undefined,
        extraRecipients: Array.isArray(body.extraRecipients)
          ? (body.extraRecipients as SerializedVaultPublicKey[])
          : undefined,
        recipientPersons: Array.isArray(body.recipientPersons) ? body.recipientPersons.map(String) : undefined,
      })
      sendVaultJson(res, 201, item)
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/seal-scape') {
      vaultService.verifySession(vaultSessionHeader)
      // Accommodate .scape archives up to the 64 MiB vault limit (~86 MiB base64 JSON) as well as local filePath.
      const body = await readVaultJsonBody(req, 92 * 1024 * 1024)
      if (body.visibility !== undefined && body.visibility !== 'private' && body.visibility !== 'shared') {
        throw new VaultHttpError(400, 'visibility must be "private" or "shared".')
      }
      const item = await vaultService.sealScape({
        filePath: typeof body.filePath === 'string' ? body.filePath : undefined,
        scapeBase64: typeof body.scapeBase64 === 'string' ? body.scapeBase64 : undefined,
        label: typeof body.label === 'string' ? body.label : undefined,
        visibility: body.visibility,
        extraRecipients: Array.isArray(body.extraRecipients)
          ? (body.extraRecipients as SerializedVaultPublicKey[])
          : undefined,
        recipientPersons: Array.isArray(body.recipientPersons) ? body.recipientPersons.map(String) : undefined,
        syncNodeUrls: Array.isArray(body.syncNodeUrls) ? body.syncNodeUrls.map(String) : undefined,
      })
      sendVaultJson(res, 201, item)
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/play-scape') {
      vaultService.verifySession(vaultSessionHeader)
      const body = await readVaultJsonBody(req)
      const playable = await vaultService.openScape({
        itemId: typeof body.itemId === 'string' ? body.itemId : undefined,
        ciphertextId: typeof body.ciphertextId === 'string' ? body.ciphertextId : undefined,
        envelopeId: typeof body.envelopeId === 'string' ? body.envelopeId : undefined,
        nodeUrl: typeof body.nodeUrl === 'string' ? body.nodeUrl : undefined,
      })
      sendVaultJson(res, 200, playable)
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/open') {
      vaultService.verifySession(vaultSessionHeader)
      const body = await readVaultJsonBody(req)
      const opened = await vaultService.open({
        itemId: typeof body.itemId === 'string' ? body.itemId : undefined,
        ciphertextId: typeof body.ciphertextId === 'string' ? body.ciphertextId : undefined,
        envelopeId: typeof body.envelopeId === 'string' ? body.envelopeId : undefined,
        nodeUrl: typeof body.nodeUrl === 'string' ? body.nodeUrl : undefined,
      })
      sendVaultJson(res, 200, opened)
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/rewrap') {
      vaultService.verifySession(vaultSessionHeader)
      const body = await readVaultJsonBody(req)
      const updated = vaultService.rewrap({
        itemId: String(body.itemId ?? ''),
        recipients: Array.isArray(body.recipients) ? (body.recipients as SerializedVaultPublicKey[]) : undefined,
        recipientPersons: Array.isArray(body.recipientPersons) ? body.recipientPersons.map(String) : undefined,
      })
      sendVaultJson(res, 200, updated)
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/rekey') {
      vaultService.verifySession(vaultSessionHeader)
      const body = await readVaultJsonBody(req)
      const result = vaultService.rekey({
        itemId: String(body.itemId ?? ''),
        recipients: Array.isArray(body.recipients) ? (body.recipients as SerializedVaultPublicKey[]) : undefined,
        recipientPersons: Array.isArray(body.recipientPersons) ? body.recipientPersons.map(String) : undefined,
      })
      sendVaultJson(res, 200, result)
      return
    }
    if (req.method === 'POST' && pathname === '/api/vault/sync-node') {
      vaultService.verifySession(vaultSessionHeader)
      const body = await readVaultJsonBody(req)
      const synced = await vaultService.syncToNode({
        itemId: String(body.itemId ?? ''),
        nodeUrl: String(body.nodeUrl ?? ''),
      })
      sendVaultJson(res, 200, synced)
      return
    }

    // Verified local home snapshots (stored inside $XPSCAPES_HOME/backups/, excluded from recursion)
    if (req.method === 'GET' && pathname === '/api/backup/list') {
      sendVaultJson(res, 200, listManagedVaultBackups(homeDir))
      return
    }
    if (req.method === 'POST' && pathname === '/api/backup/create') {
      sendVaultJson(res, 201, createManagedVaultBackup(homeDir))
      return
    }
    if (req.method === 'POST' && pathname === '/api/backup/verify') {
      const body = await readVaultJsonBody(req)
      sendVaultJson(res, 200, verifyManagedVaultBackup(homeDir, String(body.name ?? '')))
      return
    }

    throw new VaultHttpError(404, 'Not found.')
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      if (res.writableEnded) return
      if (error instanceof VaultHttpError) {
        sendVaultJson(res, error.status, {
          error: error.message,
          ...(error instanceof OwnershipProblem ? { review: error.review } : {}),
          ...(error instanceof ScopeVerificationError
            ? {
                code: error.code,
                status: error.checkStatus,
                ...(error.expiry ? { expiry: error.expiry } : {}),
                ...(error.need ? { need: error.need } : {}),
                ...(error.ids ? { ids: error.ids } : {}),
                ...(error.reset !== undefined ? { reset: error.reset } : {}),
                ...(error.evidenceRefused ? { evidenceRefused: error.evidenceRefused } : {}),
              }
            : {}),
        })
        return
      }
      sendVaultJson(res, 500, { error: error instanceof Error ? error.message : 'Internal companion error.' })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, bindHost, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const bound = server.address() as AddressInfo
  vaultService.setBoundPort(bound.port)
  if (launchSecret && launchSecret.length > 0) {
    launchProof = createHmac('sha256', launchSecret).update(`xpscapes-vault-ready@${bound.port}`).digest('hex')
  }
  return {
    url: `http://localhost:${bound.port}`,
    port: bound.port,
    homeDir,
    csrfToken,
    ...(launchProof ? { launchProof } : {}),
    stop: () =>
      new Promise<void>((resolve, reject) => {
        vaultService.lock()
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}
