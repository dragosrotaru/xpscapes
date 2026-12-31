/**
 * The records of a scope and their forms: a grant (`scope-grant`), a revoke (`scope-revoke`), a head
 * (`scope-head`) with its file, and the root file (`RootBootstrap`). The guide: docs/packages/protocol/scope.md.
 *
 * Each decoder checks the FORM only, on the canonical record bytes, before any other check. A record or a head that
 * fails one rule is junk: the walk of a scope ignores it. The decoders verify no signature of a head; the root file
 * is the one exception, because each first key log entry in it must be a key log of one entry.
 *
 * When a record breaks two rules, the decoder throws the text of the first group in the order of this file: for a
 * grant the fields, the role, the previous record and the root version, validThrough, the delegate, the bounds, the
 * end date. The guide lists each rule of each group.
 *
 * All functions here are pure: no clock, no I/O.
 */
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import {
  hasGuardianHistory,
  keyLine,
  MAX_ENTRY_SIGNATURES,
  MAX_SIGNATURE_TEXT,
  verifyLog,
  type LogState,
} from '../../identity/_domain/keylog.ts'
import { signatureForm } from '../../identity/_domain/sshsig.ts'
import { MAX_POLICY_OWNERS, policyId, policyProblem, readOwnerPolicy, type PolicyContent } from './policy.ts'
import { decodeRecord, encodeRecord, hex, type Value } from './record.ts'
import type { OwnerPolicy, ReleaseSignature } from './release.ts'
import { roleOf } from './role.ts'
import type { Need as StepNeed } from './rotation.ts'

/** The root place of a scope and its chain: the ID of the first policy of the root. */
export interface RootRef {
  project: string
  branch: string
  chain: string
}

/** The limits of the scopes. The guide lists each one with the check that uses it. */
export const SCOPE_LIMITS = {
  /** Exact-form grants and revokes of one root and scope in the top root version of a walk. */
  records: 64,
  /** Heads that one walk reads. */
  headsRead: 64,
  /** Heads that one offer gives. */
  headsOffered: 16,
  /** Heads kept for one set of counted signers. */
  headsPerSet: 2,
  /** Heads kept for one root. */
  headsPerRoot: 16,
  /** Signature items of one head file. */
  headSignatures: 16,
  /** Scope chains that one change of owners of a root carries. */
  carry: 64,
  /** Records on one carry path. */
  carryPath: 64,
  /** Scopes that one head lists. */
  headScopes: 64,
  /** Bytes of one grant, revoke or head record. */
  recordBytes: 65_536,
  /** The highest root version of a grant or a revoke. */
  rootVersionMax: 65_536,
  /** Characters of one signature text. */
  signatureChars: MAX_SIGNATURE_TEXT,
  /**
   * The greatest distance in release numbers between a cut and a release or a checkpoint that a walk follows down
   * from the cut.
   */
  later: 1024,
  /**
   * The greatest number of other release records that one check takes: 1,024 for the distance and one more, the
   * release at the height of the checkpoint, for a reset.
   */
  held: 1025,
  /** The longest life of a head at a reader: 30 days. */
  headLifeMs: 2_592_000_000,
  /** The longest life of a head that the tool writes: 29 days. */
  headLifeToolMs: 2_505_600_000,
  /** The longest life of a grant at a reader: 400 days. */
  grantLifeMs: 34_560_000_000,
  /** The longest life of a grant that the tool writes: 399 days. */
  grantLifeToolMs: 34_473_600_000,
  /** The clock skew that a reader allows: 15 minutes. */
  skewMs: 900_000,
  /** Bytes of one evidence file. */
  evidenceBytes: 2_097_152,
  /** First key log entries in one root file. */
  rootLogs: 32,
  /** Records of one post to a node. */
  postRecords: 256,
} as const

/** The SSHSIG namespace of a head. */
export const HEAD_NAMESPACE = 'xpscapes-scope-head@1'

// ------------------------------------------------------------------ the types of the records

/** The last kept release of a segment: a release of the same project and branch as the record. */
export interface Through {
  project: string
  branch: string
  sequence: number
  id: string
}

/** The bounds of the changes of owners of a delegate. */
export interface DelegateBounds {
  minThreshold: number
  allowedOwners: string[]
}

/** A grant: the root owners of root version `rootVersion` give one scope to the first policy `delegate`. */
export interface ScopeGrant {
  v: 1
  kind: 'scope-grant'
  root: RootRef
  rootVersion: number
  project: string
  branch: string
  previous: string | null
  validThrough: Through | null
  delegate: PolicyContent
  rotation: DelegateBounds | null
  expires: string
}

/** A revoke: the root owners end the open segment of one scope. A revoke has no time. */
export interface ScopeRevoke {
  v: 1
  kind: 'scope-revoke'
  root: RootRef
  rootVersion: number
  project: string
  branch: string
  previous: string
  validThrough: Through | null
}

/** One scope that a head lists: the newest record of its chain and the top of the raw walk of its delegate. */
export interface HeadScope {
  project: string
  branch: string
  tip: string
  delegateTop: string | null
}

/** A head: the head signers of the root say which chain tips are current, until `expires`. */
export interface ScopeHead {
  v: 1
  kind: 'scope-head'
  root: RootRef
  rootTop: string | null
  scopes: HeadScope[]
  expires: string
  /** Sorted `keylog1:` IDs, each one time. */
  signers: string[]
}

/** A head as a file holds it: the record bytes and 1 to 16 signature items `{ person, key, signature }`. */
export interface HeadFile {
  bytes: Uint8Array
  signatures: readonly ReleaseSignature[]
}

/**
 * The root file: one canonical record that every app builds in. `logs` holds the first entry of the key log of each
 * owner and each head signer of `first`: the base64 of the entry bytes and the signature texts.
 */
export interface RootBootstrap {
  v: 1
  project: string
  branch: string
  first: PolicyContent
  logs: { bytes: string; signatures: string[] }[]
}

/**
 * What a reader must get before it can give an answer: the needs of the walk of owners, plus a head of a root and
 * a grant of a scope. `after` is the chain tip ID, or null for an empty chain.
 */
export type Need =
  | StepNeed
  | { kind: 'head'; root: RootRef }
  | { kind: 'grant'; root: RootRef; project: string; branch: string; after: string | null }

/** The fields of a key, each after one TAB; an absent field or null is the empty text. */
const joined = (...fields: (string | number | null | undefined)[]) => fields.map((f) => f ?? '').join('\t')

/**
 * The key of a need: one case for each kind, each field in it. A list of needs holds each key one time, sorted by
 * the UTF-8 bytes of the key. The key is the kind and then each field in a fixed order, each after one TAB
 * (U+0009); an absent field or null is the empty text. No field can hold a TAB: an ID has none, and the name of a
 * project or a branch has no control character.
 */
export function needKey(need: Need): string {
  switch (need.kind) {
    case 'keylog':
      return joined('keylog', need.person, need.after)
    case 'change':
      return joined('change', need.version)
    case 'record':
      return joined('record', need.id)
    case 'head':
      return joined('head', need.root.project, need.root.branch, need.root.chain)
    case 'grant':
      return joined(
        'grant',
        need.root.project,
        need.root.branch,
        need.root.chain,
        need.project,
        need.branch,
        need.after,
      )
  }
}

// ------------------------------------------------------------------ the texts

/** The fields of a grant: the key set at the top or in `root`, `v`, `kind`, the root names, the branch, the size. */
export const GRANT_FORM = 'The record does not have the fields of a grant.'
/** The fields of a revoke. A revoke has no role text: a project with no role gets this text. */
export const REVOKE_FORM = 'The record does not have the fields of a revoke.'
/** A grant for a project with no valid role, or from a root with a role prefix. Also a root file with a role prefix. */
export const SCOPE_ROLE = 'A grant is for a software: or registry: project, from a root outside those names.'
/** `previous` or `rootVersion` is not valid. */
export const SCOPE_PREVIOUS = 'The previous record or the root version is not valid.'
/** `validThrough` is not null or a release of the same project and branch. */
export const SCOPE_THROUGH = 'validThrough must name a release of the same project and branch.'
/** `delegate` is not the content of a first policy with no head signers. */
export const SCOPE_DELEGATE = 'The delegate is not a first policy, or it names head signers.'
/** `rotation` is not null or valid bounds that hold the delegate. */
export const SCOPE_BOUNDS = 'The bounds of the delegate are not valid.'
/** `expires` of a grant is not a time in the one form. */
export const SCOPE_END_DATE = 'The end date is not a time in the form YYYY-MM-DDTHH:MM:SSZ.'
/** A head or its file is not in its form, except the list `scopes`. */
export const HEAD_FORM = 'The record does not have the fields of a head.'
/** The list `scopes` of a head is not valid. */
export const HEAD_SCOPES = 'The scopes of the head are not valid.'
/** The root file does not have its fields, or `first` is not a first policy. */
export const ROOT_FILE_FORM =
  'The root file does not have the fields v, project, branch, first and logs, or first is not a first policy.'
/** The first policy of a root file names no head signers. */
export const ROOT_HEAD_SIGNERS = 'The first policy of the root must name head signers.'
/** The list `logs` of a root file is not valid. */
export const ROOT_FILE_LOGS =
  'The root file must hold the first entry of the key log of each owner and each head signer, once each, sorted.'
/** The root file hex text is not non-empty lower-case hexadecimal of even length. */
export const ROOT_BOOTSTRAP_HEX = 'The root file must be lower-case hexadecimal text of even length.'

/**
 * The one built-in root file for the apps, as the lower-case hex text of its canonical record bytes, or null until
 * the owner makes the real root. An immutable text so no caller can change shared bytes: decode it fresh with
 * `loadBootstrapHex` at each use.
 */
export const ROOT_BOOTSTRAP: string | null =
  '28363a736d6170403128373a6b6272616e6368353a74726f6f742928363a6b666972737428363a736d617040312831323a6b686561645369676e65727328363a736d6170403128373a6b6f776e6572732837333a746b65796c6f67313a3861353838336434393530313363363466323830333039623937343764376636383063326330386534343130383664616662363434376331663132646630663429292831303a6b7468726573686f6c64393a69000000000000000129292928373a6b6f776e6572732837333a746b65796c6f67313a3366353039393966373037656235383531613133366466646261613062376138636530363164306332656630666361616433393733663533396336326232633329292831303a6b7468726573686f6c64393a69000000000000000129292928353a6b6c6f67732828363a736d6170403128363a6b6279746573333036313a744b44593663323168634541784b4467366132526c646d6c6a5a584d6f4d5451774f6e527a6179317a633267745a5751794e5455784f5542766347567563334e6f4c6d4e7662534242515546425232354f636b7859546e7068517a4673576b524a4d55355552545652527a6c33576c6331656d4d795a33565a4d6a6c305155464251556c495448426f4b33493564554e6b5130566c6547354c5a586c79557a464a62484a69516c6b305330307754324e764b326845526e64776555707a5155464251555249546e7068524841305930684f616c6c59516d786a647a30394d5467304f54703063334e6f4c5731735a484e684e4451745a5751794e5455784f5342425155464252544e4f656d46444d58526952314a36575652524d457858566d744e616c55785456527251554642566b463353574e4a517a6c6d4e56645162456f3161326c316347646b6356706d57554a5a616b39584e32314e535868695233517859304652526a523355305a4d556e565a62327435575870524e6b6c55556d465463454e4d656a4e4e516b464f4d6e467a4d564e485332684353566c765432747a6157633453465259636b31684b7a4a7953557052626a6c4f4f55397856544a4461445a6a54586f306145307a65556f7853484a534f56705761584e465a314a54516e4e77576d6c694d4546345a305633526a427a64466c726355343061444577536c564859336c6f4e6a686c54573570655534324b33566f555745305555356f55445a724e31464d5a4734355130527859567075566e56504b32673454544e35565768764d546853526b564e62585a57566a63726233564e655764556444684b4e54427555545a53513264744d6e6479516a41345431705353485a7161314674614441314e32526d5a454e474f453078563368716557316e515452774c30394b62573872563370305258417a4e6b5a6a4e464648566b315156444a7a576a464d55486b33565339796555356a5633707556444a754b7939545645704f616c6b344f55354c6144463155557469637a646b4d6c4572565745316331687461464e615657383362445a6b4d55357054465270634564496330525762566b30596d6c425644646d576c4e565747524d635759795432354b536b463156586b7861554e345548597963557468616b39544b315636626a6c32567a5a4c57537449626a5932575755775646644254555671546e6434556d644764475243513168474e6d786d5a3352575454564553314a434b7a5a595a3249784e4731465133646c5748705856324a4c565851325a30354b555664535444465a5355354364574631626c706d4d476b336154685154486848523364706356637964465630557a64514c334e714d4864714e43744961304e7162444669555870744d57747a554546515248564b53476871616d4e46646c6c7755466733553263794e464e4c4c7a51784e45463055477333575531556245685964465a56636b744f4e43746a64553935626b5a6f565764614d6e424552484a474e546772623370555331424c4e4449776558466d4f475a4a57455a4d63474e6a4e4555305331687857454a4a574730325a6e425156464e4d53567069564842326147396f616b526a516d3131655668694c79733065546c7165485931547939695a316435593168495a445a436330646c62574e6b5455707261316c55576c70705a5642354d6b5a4c52474a4b55573933575577324d446c7065555a425355357a56464a4c535770765547785653577833656d737956575134636b644465446732546d74454d576846596c6778654870684e7939304f476873596c70424e456c436545637862486c784e336c704d565a4c615852494e6b34334d55524e6331553159545a6a59565271595452335131706163446c445a584633625552735a305a424f444e4e5157787365486f3463326f3355464a564d477059596d593161336c734d6b355152466450616e4a504d4464434e574e544b32354b4c314676656a4e756455643457584e4e57565534656e4d795648686c5332686f53336431566d4674646e4e6d564574716156465a61553979574668684d7a6b766130684d574578325157677763334e595331453053444e32626b5134526e647855464e455530773455564231513278584e3055325a31707451544176516a56305a6b78464d466c6b5248517964586b765644566f556e5672557a457963445242645731766147707a6247687851305636526c466e5448704a61544a565446704361475a78613256556246524b4f5856526231704555306c4a4e6a42704d574670636e4a775258647a64306851636b64785457564265586b315548646c643235445a56417851325a43656e4e5762586433625738344d3046685447747064446446646a46734d6d5a3255433968635455354b3077305555564653485a6e5245566d656b74344e486456656c59345a3235565247684657575257516e4e564d6b5a43547a566f4e5752335255314a4f575646556c4a6e4c316772615652346443397755446c304d6e4a724e79744c52545a30566c4a49646c424a59574e4b57545a765654637a626c4a52544852495a31417264474e564d485648566c4d31545549304d6e524f62486c495a56646d4e7a52786455644e53485978536a424c656c64574f455254546a4e4f654774484e314a496479393457585a6f635668724d4756305358643363324e35515735794f5868596555526e4d58564e536d467351693877623151355a585a6b5530563255315132624646474f57464a59314e734f55464d4d4664485a45684f5130567356465a5955303932646a4670636e4279644442305a465252536e645664586f775244567a645374756230525857574a3563474e314c3152435a33645a526c704d55564232645664575a545256547a526f5a446c724e574e52636c68575257744a4e44686c546b64714e446c57636c4655515863304d5852474d576876595535784c7938795a5451765a6e6853636b6846516e6c6b55446730546d74304c7a52455a6d746c4d303479563267356230687a65455a4f63433954517a524a5654647059314a71513342465431564e614456584d465670656a4172546b56705157684b57474e3463545657656e4270556a424a4d6a564d636a524365464233635855785a31646f56445a794b7a427554485a6b5231467264544e77616c6c324d464633534774795154524e4f55684a515563794d6b5176524746434f487045643152474b31705655566c326158426f63454a4f626d6378536c4673557a4a42634746614e54423355484670524445725a6c464e636b4e4f545531685745315963466468517a51324e476c4d556d35335348564962576733634646335a6b464d4d45354353556b77526e5668554856454e307474516a41794f55686a4d4534325758685a4d6e4e565933567162456f76544668474f476333646e673353584d795a3156515933524657466b7a4d3342504d5574365a7a52716454633364444a696331637261484e4c636b5230615731596258526863444a6d564870585753394961304648597a6432597a5a6856576c71535752744b7a4e454d6a513554327452544770745556524b64544269636d5254545842314d7a686e567a566c62457855543352454d30684564457468545764704e58677255544e4253315671636d52304d31644955315a6d5532394b533368496345453256565a314b536b6f4e54707261326c755a4445774f6e5270626d4e6c63485270623234704b4455366132356c6548516f4d5441304f6e527a6147457a4f4451364f5455305a5445324d574d34596a646a596a63354d7a4d314e4751774e444d7959575a6d4d6d56684f4451305a57526c4e6d466d5932557759545a6d595751334d6a5132595749324d6d4d324f544d315a474a6d4d32526b5954466b597a6b774d5455355a44566d4f5441304d5451344e445a6b5a474a6b4d5745334d7a4e694b536b6f4f54707263484a6c646d6c7664584d784f6e6f704b44633661334a6c64474670626967704b5367304f6d747a5a5845354f6d6b41414141414141414141436b6f4e7a7072633356706447567a4b4449334f6e527a6179317a633267745a5751794e5455784f5542766347567563334e6f4c6d4e76625449774f6e527a633267746257786b633245304e43316c5a4449314e5445354b536b6f4d6a7072646a6b366151414141414141414141434b536b3d292831313a6b7369676e617475726573283338343a742d2d2d2d2d424547494e20535348205349474e41545552452d2d2d2d2d0a55314e4955306c48414141414151414141464941414141616332737463334e6f4c57566b4d6a55314d546c416233426c626e4e7a6143356a623230414141416763756d4836760a32344a30495237476370374b744c5569577473466a676f7a5135796a36454d58436e496d77414141414d63334e6f4f6e687763324e686347567a414141414558687763324e680a6347567a4c57746c655778765a304178414141414141414141415a7a614745314d5449414141426e41414141476e4e724c584e7a6143316c5a4449314e544535514739775a570a357a6332677559323974414141415146704f4c4d325961496537454d41397248575751767533354642334966547750544b614e77306970637173573444394b4862784f636a450a69727477344a506c46794f686c6c384b6d463361376d4e7676576b526d5159464141414143513d3d0a2d2d2d2d2d454e4420535348205349474e41545552452d2d2d2d2d0a353338323a742d2d2d2d2d424547494e20535348205349474e41545552452d2d2d2d2d0a55314e4955306c484141414141514141425673414141415463334e6f4c5731735a484e684e4451745a5751794e5455784f514141425544416877674c312f6c592b556e6d534b0a366d4232706c396746694d35627559776a4673613356774241586a4249557447356969544a6a4e446f684e46704b6b497650637745413361717a5649597145456869673653790a4b4477644e65737872376173676c4366303330367054594b4870777a5069457a66496e55657448316c574b775342464947796c6d4a765144474154415853793169536f3369480a58516c515a7a4b4872783479654c4933723636464272684132452f7154744174326630494f70706d645734373648777a664a53476a58784555517961395658763669347a4b420a4f33776e6e53644470454b4362624373485477356c45652b4f52436148546e743139304958777a566247504b614144696e38346d616a35624f30536e666f567a68415a5577390a5061786e55732f4c74542b76493178624f6450616637394a4d6b324e6a7a3030714857354170757a74335a443552726d786561464a6c536a75587033553249744f4b6b5965770a4e575a6a687549425074396c4a52643075702f5936636b6b4335544c57494c452b2f616f70714d354c35544f663239626f706a34656672706837524e594177534d33444647410a573130454a635871562b4331557a6b4d7045483770654276586959514c4235664e5a5a737053337141306c425a45765667673047357136646c2f534c754c773876455962434b0a7062613153314c732f2b79505443506a3465514b4f585674444f625753773841384f346b65474f4e775339696b3966744b44626849722f6a586743302b547467784f556465310a5653736f336a357934374b63574653426e616b4d4f73586e7a366a4e4d6f38726a62544b702f7838686355756c787a6754677065706345686562702b6b394e4973686c744f6d0a2b4769474d4e774761374a64762f376a4c3250472f6b37397542624a786364336f47775a365a7830776d5352684e6c6d4a342f4c59556f4e736c436a4267767254324c4955410a6732784e456f694f672b56516958444f545a52337973594c487a6f325150574552746658484e72762b33794756746b44676748456257584b72764b4c5655714b30666f3376550a4d7978546c727078704f4e726a414a6c6d6e304a367243594f574155447a6377435758485079795073394654534e64742f6d544b585930384e59364f73375473486c784c36630a6e39436a50656534624669777868547a4f7a5a5046347147457243355671612b78394d714f4a426949367464647266332b51637463753843485379786370446766652b6350770a58436f39494e497678412b344b5662735471426d59445438486d313873545268304f3361374c39506d464736524c58616e6743366169474f7957476f49544d564341764d694c0a5a51746b47462b7152354f564d6e323543686b4e49676a72534c56714b75756b54437a41632b73616f7834444c4c6b2f423743634a342f554a38484f7857624443616a7a63420a6f75534b3373532f57585a2b382f3971726e33347668415151652b414d522f4d72486a42544e58794364514f4552683155477854595545376d486c334151776a3134524647440a3966364a5047332b6b2f323361755476346f54713156456538386870776c6a7168547665644641753065412f3631785453345a564c6b77486a613032584964355a2f766971340a5977652f556e51724e5a58774e49336333475162744566442f46692b477065545236306a4443787a49436576334666494f445734776c7155482f536850313639314953394a500a71564158316f68784b5830417652595a3063304953564e566449362b2f574b756d75335331314e416e4253375051506d79373665674e5a68764b6c7937394d47444267566b740a412b2b355a563768513769463332546c784374645553516a6a78343061506a315774424d44446a5730585747686f32722f2f5a376a392f4647736351484a302f7a673253332f0a674e2b523763335a61483267657a4555326e39494c676854754a78474d4b6b51355179486c6252534c50543430534943456c647a47726c584f6d4a48516a626b75766748452f0a437137574261465071763753637539305a435337656d4e692f52444165537344677a3063674162625950384e6f487a4d50424d58356c5242692b4b6d476b45326544556c43560a4c59436c706e6e54412b71495058353941797349307778706378656c5a6f4c6a726949744766416534656148756c4442384176513045676a5157356f2b3450737159485462300a647a5133706a466a61785279364f556e387463587944752f4873697a61425139793052646a66656b3755724f44694f377675335a75786236477771734f324b5a656131716e5a0a39504e5a6a386551415a7a75397a7070534b4d683262376350626a30365241754f5a424d6d375275743149796d37667942626c3655744d36305063634f30706f79434c6e48350a44634170534f7432336459644a56394b676b7245656b447052573441414141526548427a593246775a584d74613256356247396e514445414141414141414141426e4e6f59540a55784d674141436338414141415463334e6f4c5731735a484e684e4451745a5751794e5455784f5141414362544e7444767079336d564b72613673626f5a6454304952616f330a5235734b3875636e524e687638546b626c70416a6871427069786833574279323761674444685330306d3279696a7635415846507a6c6b3138345a304a676e7465526573616b0a7a6575494e5a633752416576562b46696868705469613162444e4952676a7339645246774c4853322b65366461634d614f52314271716563353574784a50746876354573684d0a57564e4c7a5148716647696b4f6b327571464a3677314a2f33686c33762b68515a5470613869564a7a37656d456b77762f4164574c6a3632653357594f77373070494c6877740a3861325949797a514d6d616c7131395066753045386d61577a347971312b5a43714279357851653955364c463244424a73477746326c3179556c722f5a4b47443546454c37610a6e4e46362f592f37534a68714d2f4c4a43637433485169433068715453776741695a4f5a6e6d39397738472b4d5a4a526f6c366f54704c6553685a502b6f376755626c7454570a757a44744b72686e33356e2b4651334d7430777a68426a5639715a475468573337366d4d4e384b6b30724e45314a794659376f764b536f644c6c485a3570496b2f5a4e4b447a0a4635767141314b543851696d6c4c7977484e69746d35747270545550317564674938533769756c39426b494e523365457937434b48384e6b667762696933346c5a7a532f78520a314861634f70664e4f624c4570696878627742617531612f6d49664b4151644561752f497a3041534d59467269784750595545393169454e6f67484558303841656e2b762b420a6c5232627138424f6a474c572b4942662f69544932446c2b6a327832346a4a664b794e727552486c5556694c437256333431586543783055784a45484a2f704c5938726f6c780a46412f775068345a6a427a476c7863486553652b4b4c6a51564174564b70766670556f422f4b2f6f6d353754456f776a375752673479506d48474b4e6b48333848674a5856730a586d3974794d6f4a63362f742f6e362f2f6d75524c3774624b4d56437439414c3733317671586358393241637a313578506b4d466c61357433674a6e7434554e2f34653547550a5037412b3432362b4f57447a42526d33675337552f4a576b68424631304956685058384b69714d7262445669455257737866636963487146377761717742524e5436536a6a6a0a496d6855366b334763354446386f7a55614936734c4f5871654630356c754f5634636f54746f50757835537366743248413054467a7563435537664b767558487645455462690a3656464d766f6d55585636417832366c6f61436b3031704b71756e624745536756734e3167326b365a46763448784969515467744e4c534c677a48305a41446a636a7751306e0a366e743249496f5646707035625569516c58414f62626c5255637772444953305669304475743963337975746665646b5a3144656161573235335139413974485441384b6b340a3564656d6946692b5a4f4272622f6a565546716f455767384d38772b434d6f4a706d59416f716156456179306a4f765147314f644c68774741767a69527572756b66426a704a0a704d393265354775564c3241563569687154464555356866336d45516657454f555246512f5039555956446d347052643463524e6331735349504c492b5438776262754d45660a376173696a6e422f666b48624778615842534c6e6e63572f35464859354c4b4834364e42354d703439314f4f32727953675775694f524d4770377231324d72326579396466550a325575766c62476c4d7038735747456e6c534c4965766632484e764377794d53674c753077414466586b2b7443346e4f30314d486e4a623662443945696b36575a436b7838720a6e64556852374e44365a7144762f36372b76376b4c38456b4950434c5458493336502b535478374e73496539683655744d53426b5a434973674879677559462f6144634e54440a616238576e5458654230554d316a596a766b37573867483436514b63626b79442b71433273492b395241534244564d5a79467635756339614865775a6378684f724b657573450a674363535a7a4b546a763049614f434b6f4d426e587178667750572f41676545754c79795453534e4631624f4e55704c494757617145384e632b4f3578413755316b766737540a6232507a6c3459653157704d426e35753454486f6a565942523239316761355152314e774a4c476362554e647a6758496e6d2b6673535964656a5739784f67397a4d5273454e0a53426d68694f755654493335323469795672366d506d4552753868506b5334466a516c50554b474d716b547349756a6f4e6930364657443049377258515669565a65793134710a355a412f716d52716432684b5a6d6c66326e413259395655737843567232624a722b346f5679757841494c71507a385977555059626a6958566e5748433533475a6c363745610a4f6a7670736e756e4d343879423751586c69443558656c796f512b65664343646a2f39714562614b515951304c6d427571474d797841735350674b6a344f456b414548564a520a5365596971363633567079577578496f41474a796a5044574b776f6a313536616572435461325a35526c2f4b64566149787650326a386e31734479367935542b7a6271446d640a5365326f746d32495a7055756f59775733572f4665736c41386637557167486f6b48656f46477133446e416d52374667556c4d51566d364f614c626243624454413437644d780a5043646c7864463236727770695a7864794367386948666f4b526e3861575a2b6e4371507069326e4842587a6a5032536b72767249756337657444696f5737586a69493668460a5a6277666762326664784c5a7a4f686c4e453175656f78474631463953446c7134746d63644c31546f737139624f4b3345385a3158496336777568316a4869487069704166790a6f314d56365830584a717075612b7235313373556d39356a5165363044654b6766306647757656504573744a366148415149652b2b367571757761377147374776653059764f0a787676494c4f73544933576f4d592b6f6953704e637a4b385372323334394a424a4945306e356d52636c793367382f6d735666713851514e2f6c526a6959696332426a774e720a344c7a475455632f654a7a6d554d51724677686c315151515672473448322b4b3769696475616a6f7654694f4e3862703966746b696d4166526c33756f71556b4971307463670a596131317a45724a746c4e66544953766f686d78306d77487765334e67376b6b3933482f37306e7a5662594e4a2f4f4754594e6751414372706d694e5a7774784b62676a416a0a71593436336275324951412b365172307446503063666969465571324c5a397474557346365a6735586d55724f504b376b42394d45656145414c526a6b526b472f39576d6b720a39776f4a4d6868364471372b535679516d746f58324b7238796e6c366c547342583777566c4f684b2b3247597a355876636f4b4175415036653964544559686a32517a666e720a486d7634336f387047775162614e4545367241494d4d646636666458585646496b687164426c37374272314b4b71326a61614165646c6c393456436c37374f366a7a7355614e0a74572f4a774e686344304645456a637a78726e706b7a7a395432746b59424737772b6f2b5a4e717a6b777665586369754554564635455271586157776a57735634624f7245360a514470365650696a594c437269735637746c5245396531725135332b434f7861355478754d4a3231395a5630794f6c616941666b376e7133774b5636767035586c7238516f670a304c48493337314449387064767452546c53477a2f39726a376b62553875766b4a5844734e565946326a766c49314436703032504b6133625331736e356c3250762f4576524c0a553257637136567763487a7a6464726e756a676c4a306f716158523464632b374531737974376f4343486f6a3767752b61774f42704968384c782f6758727a4f43464b4b70730a6357327331454b5a42376950636e52565655474c566c345163776a5855435766615a495a44746530324853432b3769423952356465346f525a504c7852322f496c5743394f560a53393837782b51572f37477a5874484a43684e77653755705a4e34797052423849654f4c62544e4c673548744578534a433255766451716679377443446e456b7a706c4b6d510a484561374437656c7a582b4e626c6d39685a383570364444496e64327944497634444470566f656739547a64545030737933625568596b484a4b486a667870346a63692b57750a67416f6830474f6c2b6738524779513552324270625a6968733753367864626f4668346f54565a726333716a71617934332b384d485652366a706a423275546d3741457157470a752b302b414141414141414141414141414141414141414141414141414141414141414141414141414141414141455238714d515143396444337a5539576f462b74334746500a39534a555632374737503467462f73696e3547306c553556452b594b615875366d754c57774c677452505138624a3156522f3432725467677764467566526d6f3667453d0a2d2d2d2d2d454e4420535348205349474e41545552452d2d2d2d2d0a29292928363a736d6170403128363a6b62797465733435373a744b44593663323168634541784b4467366132526c646d6c6a5a584d6f4f44453664484e7a6143316c5a4449314e54453549454642515546444d30353659554d78624670455354464f564555315155464251556c4c517a644953326468654774476155566a624531504d5546494e486b3563574e475330706e4f486471616c6c70517974575247673262455a6d4b536b6f4e54707261326c755a4445774f6e5270626d4e6c63485270623234704b4455366132356c6548516f4d5441304f6e527a6147457a4f445136596d55324e32597a5a5759354f575930596d4d324e32526c59324d7a5a6a566c4e47497a59545a694e6d4a6a596a67344d7a51794d6d59324e6d45334d4451784f5759774d324e6b4e3245334f57566b596a41794e446b304d544e694d5745794e54686d4d7a4e685a6a6c6b595751354d3259305a5449315a6a5a684d4463304b536b6f4f54707263484a6c646d6c7664584d784f6e6f704b44633661334a6c64474670626967704b5367304f6d747a5a5845354f6d6b41414141414141414141436b6f4e7a7072633356706447567a4b4445794f6e527a633267745a5751794e5455784f536b704b444936613359354f6d6b41414141414141414141696b70292831313a6b7369676e617475726573283331353a742d2d2d2d2d424547494e20535348205349474e41545552452d2d2d2d2d0a55314e4955306c48414141414151414141444d414141414c63334e6f4c57566b4d6a55314d546b41414141676f4c73637142724751574952795577375541666a4c327077556f0a6d447a434f4e69494c35554f487155563841414141526548427a593246775a584d74613256356247396e514445414141414141414141426e4e6f595455784d67414141464d410a4141414c63334e6f4c57566b4d6a55314d546b41414142413164754a3377446c5665785362696a2f35472b597575376b647958335a4f6e33525574416c6b6c474e72576833460a52754f4133625968662f6a2b5349717a654357506143426f4a684b6c2f4f545a6a794a35397243413d3d0a2d2d2d2d2d454e4420535348205349474e41545552452d2d2d2d2d0a292929292928383a6b70726f6a656374393a7478707363617065732928323a6b76393a6900000000000000012929'

/** An official XP Scapes seed node pinned beside the built-in root. */
export interface OfficialSeedNode {
  readonly name: string
  readonly origin: string
  readonly nodeKey: string
  readonly region: string
}

/** The canonical live official XP Scapes seed nodes. */
export const OFFICIAL_SEED_NODES: readonly OfficialSeedNode[] = [
  {
    name: 'Ulysses',
    origin: 'https://ulysses.xpscapes.net',
    nodeKey: 'nodekey1:2758ea382ac143b6e6a577a948e29b8f06aaa2e035be325220396dad28f18a75',
    region: 'ca-homelab',
  },
  {
    name: 'Odysseus',
    origin: 'https://odysseus.xpscapes.org',
    nodeKey: 'nodekey1:295c3b8e4fde8e0c8c840bb138c68264e563a3f71e05e96acb9dafb482b8eb79',
    region: 'ca-homelab',
  },
] as const

// ------------------------------------------------------------------ the reader of a project

/**
 * Which reader a project gets: `scope` for a role project (`software:<name>` or `registry:<name>` with a valid
 * name), `bad` for the prefix `software:` or `registry:` with a name that is not valid (never the plain reader),
 * and `plain` for each other project.
 */
export function readerOf(project: string): 'scope' | 'plain' | 'bad' {
  if (typeof project !== 'string') return 'bad'
  if (roleOf(project) !== null) return 'scope'
  return project.startsWith('software:') || project.startsWith('registry:') ? 'bad' : 'plain'
}

// ------------------------------------------------------------------ small forms

const STATEMENT = /^stmt1:[0-9a-f]{64}$/
const POLICY = /^policy1:[0-9a-f]{64}$/
const PERSON = /^keylog1:[0-9a-f]{64}$/
/** The base64 text of an entry of 65,536 bytes. */
const MAX_ENTRY_TEXT = 87_384

const statement = (value: unknown): value is string => typeof value === 'string' && STATEMENT.test(value)
const person = (value: unknown): value is string => typeof value === 'string' && PERSON.test(value)
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max

/** Exactly these keys, in any order. */
function keys(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  if (!object(value)) return false
  const own = Object.keys(value)
  return own.length === names.length && names.every((key) => Object.hasOwn(value, key))
}

/** The name rule of a release: 1 to 512 characters and no control character. */
function name(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length > 512) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false
  }
  return true
}

/** Strictly ascending by UTF-8 bytes, so also distinct. */
const ascending = (list: readonly string[]) => list.every((x, i) => i === 0 || compareUtf8(list[i - 1]!, x) < 0)

/** A list of 1 to `max` key log IDs, strictly ascending. */
function persons(value: unknown, max: number): value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) return false
  for (let i = 0; i < value.length; i++) if (!person(value[i])) return false
  return ascending(value as string[])
}

/**
 * True when the value is a time in the one form `YYYY-MM-DDTHH:MM:SSZ` of a real date and time (no 24:00, no
 * second 60, no 30 February). `parseScopeTime` uses the same rule.
 */
export function isScopeTime(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return false
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.slice(0, -1) + '.000Z'
}

/** The root of a record: exactly `{ project, branch, chain }`, two names and the ID of a policy. */
function rootForm(value: unknown): value is RootRef {
  return (
    keys(value, ['project', 'branch', 'chain']) &&
    name(value.project) &&
    name(value.branch) &&
    typeof value.chain === 'string' &&
    POLICY.test(value.chain)
  )
}

/** The decoded value of record bytes of at most 65,536 bytes, or undefined. */
function canonical(bytes: unknown, max: number): unknown {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > max) return undefined
  try {
    return decodeRecord(bytes)
  } catch {
    return undefined
  }
}

/** A copy of a policy content with only the fields that it has: a field with the value undefined is absent. */
function content(policy: PolicyContent): Record<string, Value> {
  const out: Record<string, Value> = {}
  for (const [key, value] of Object.entries(policy)) {
    if (value === undefined) continue
    if (key === 'headSigners') {
      const signers = value as PolicyContent['headSigners'] & object
      out[key] = { owners: [...signers.owners], threshold: signers.threshold }
    } else out[key] = Array.isArray(value) ? [...(value as string[])] : (value as Value)
  }
  return out
}

const rootValue = (root: RootRef): Value => ({ project: root.project, branch: root.branch, chain: root.chain })
const throughValue = (through: Through | null): Value =>
  through === null
    ? null
    : { project: through.project, branch: through.branch, sequence: through.sequence, id: through.id }

// ------------------------------------------------------------------ grant and revoke

const GRANT_KEYS = [
  'v',
  'kind',
  'root',
  'rootVersion',
  'project',
  'branch',
  'previous',
  'validThrough',
  'delegate',
  'rotation',
  'expires',
] as const
const REVOKE_KEYS = ['v', 'kind', 'root', 'rootVersion', 'project', 'branch', 'previous', 'validThrough'] as const

/** The fields that a grant and a revoke share: the key set, `v`, `kind`, the root and the branch. */
function sharedFields(r: unknown, names: readonly string[], kind: string): r is Record<string, unknown> {
  return keys(r, names) && r.v === 1 && r.kind === kind && rootForm(r.root) && name(r.branch)
}

/** The role: a role project, from a root place with no role prefix. */
const roleForm = (r: Record<string, unknown>) =>
  readerOf((r.root as RootRef).project) === 'plain' && typeof r.project === 'string' && roleOf(r.project) !== null

const versionForm = (value: unknown) => integer(value, 1, SCOPE_LIMITS.rootVersionMax)

/** `validThrough`: null, or exactly `{ project, branch, sequence, id }` of a release of the record's place. */
function throughForm(value: unknown, r: Record<string, unknown>): boolean {
  if (value === null) return true
  return (
    keys(value, ['project', 'branch', 'sequence', 'id']) &&
    value.project === r.project &&
    value.branch === r.branch &&
    integer(value.sequence, 0, Number.MAX_SAFE_INTEGER) &&
    statement(value.id)
  )
}

/** The delegate: the content of a first policy, with no `version`, no `chain` and no `headSigners`. */
function delegateForm(value: unknown): value is PolicyContent {
  if (!object(value)) return false
  if (Object.hasOwn(value, 'version') || Object.hasOwn(value, 'chain') || Object.hasOwn(value, 'headSigners'))
    return false
  return policyProblem(value) === undefined
}

/**
 * The bounds: null, or exactly `{ minThreshold, allowedOwners }` with 1 to 16 sorted key log IDs and a threshold of
 * 1 to their number. The delegate lies inside: each owner is an allowed owner, and its threshold is at least
 * `minThreshold`.
 */
function boundsForm(value: unknown, delegate: PolicyContent): boolean {
  if (value === null) return true
  if (!keys(value, ['minThreshold', 'allowedOwners'])) return false
  const allowed = value.allowedOwners
  if (!persons(allowed, MAX_POLICY_OWNERS) || !integer(value.minThreshold, 1, allowed.length)) return false
  return delegate.owners.every((owner) => allowed.includes(owner)) && delegate.threshold >= value.minThreshold
}

/**
 * Reads a grant. It throws the text of the first group of rules that fails, in this order: the fields
 * (`GRANT_FORM`), the role (`SCOPE_ROLE`), the root version and the previous record (`SCOPE_PREVIOUS`),
 * `validThrough` (`SCOPE_THROUGH`), the delegate (`SCOPE_DELEGATE`), the bounds (`SCOPE_BOUNDS`) and the end date
 * (`SCOPE_END_DATE`).
 */
export function decodeGrant(bytes: Uint8Array): ScopeGrant {
  const r = canonical(bytes, SCOPE_LIMITS.recordBytes)
  if (!sharedFields(r, GRANT_KEYS, 'scope-grant')) throw new Error(GRANT_FORM)
  if (!roleForm(r)) throw new Error(SCOPE_ROLE)
  if (!versionForm(r.rootVersion) || (r.previous !== null && !statement(r.previous))) throw new Error(SCOPE_PREVIOUS)
  if (!throughForm(r.validThrough, r)) throw new Error(SCOPE_THROUGH)
  if (!delegateForm(r.delegate)) throw new Error(SCOPE_DELEGATE)
  if (!boundsForm(r.rotation, r.delegate)) throw new Error(SCOPE_BOUNDS)
  if (!isScopeTime(r.expires)) throw new Error(SCOPE_END_DATE)
  return r as unknown as ScopeGrant
}

/**
 * Reads a revoke. It throws the text of the first group of rules that fails, in this order: the fields and the role
 * (`REVOKE_FORM`), the root version and the previous record, which is never null (`SCOPE_PREVIOUS`), and
 * `validThrough` (`SCOPE_THROUGH`).
 */
export function decodeRevoke(bytes: Uint8Array): ScopeRevoke {
  const r = canonical(bytes, SCOPE_LIMITS.recordBytes)
  if (!sharedFields(r, REVOKE_KEYS, 'scope-revoke') || !roleForm(r)) throw new Error(REVOKE_FORM)
  if (!versionForm(r.rootVersion) || !statement(r.previous)) throw new Error(SCOPE_PREVIOUS)
  if (!throughForm(r.validThrough, r)) throw new Error(SCOPE_THROUGH)
  return r as unknown as ScopeRevoke
}

/** The canonical bytes of a grant. It checks nothing: a writer decodes the bytes again to check the form. */
export function encodeGrant(grant: ScopeGrant): Uint8Array {
  return encodeRecord({
    v: grant.v,
    kind: grant.kind,
    root: rootValue(grant.root),
    rootVersion: grant.rootVersion,
    project: grant.project,
    branch: grant.branch,
    previous: grant.previous,
    validThrough: throughValue(grant.validThrough),
    delegate: content(grant.delegate),
    rotation:
      grant.rotation === null
        ? null
        : { minThreshold: grant.rotation.minThreshold, allowedOwners: [...grant.rotation.allowedOwners] },
    expires: grant.expires,
  })
}

/** The canonical bytes of a revoke. It checks nothing. */
export function encodeRevoke(revoke: ScopeRevoke): Uint8Array {
  return encodeRecord({
    v: revoke.v,
    kind: revoke.kind,
    root: rootValue(revoke.root),
    rootVersion: revoke.rootVersion,
    project: revoke.project,
    branch: revoke.branch,
    previous: revoke.previous,
    validThrough: throughValue(revoke.validThrough),
  })
}

/**
 * The slot of a grant or a revoke: `slot1:` and the hex SHA-256 of the canonical bytes of
 * `{ kind: 'scope', root, rootVersion, project, branch, after: previous }`. A grant and a revoke share the kind
 * `scope`, so they are rivals at one position of the chain.
 */
export async function scopeSlot(record: ScopeGrant | ScopeRevoke): Promise<string> {
  const bytes = encodeRecord({
    kind: 'scope',
    root: rootValue(record.root),
    rootVersion: record.rootVersion,
    project: record.project,
    branch: record.branch,
    after: record.previous,
  })
  return 'slot1:' + (await hex('SHA-256', bytes))
}

// ------------------------------------------------------------------ head

const HEAD_KEYS = ['v', 'kind', 'root', 'rootTop', 'scopes', 'expires', 'signers'] as const

/** The list `scopes`: 1 to 64 items of exactly 4 keys, strictly ascending by project, then branch. */
function scopesForm(value: unknown): value is HeadScope[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > SCOPE_LIMITS.headScopes) return false
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i]
    if (!keys(item, ['project', 'branch', 'tip', 'delegateTop'])) return false
    if (typeof item.project !== 'string' || roleOf(item.project) === null || !name(item.branch)) return false
    if (!statement(item.tip) || (item.delegateTop !== null && !statement(item.delegateTop))) return false
    if (i > 0) {
      const before = value[i - 1] as HeadScope
      const order = compareUtf8(before.project, item.project) || compareUtf8(before.branch, item.branch as string)
      if (order >= 0) return false
    }
  }
  return true
}

/** A key in its one form: the `.pub` line with no comment that `keyLine` gives. */
function keyForm(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > MAX_SIGNATURE_TEXT) return false
  try {
    return keyLine(value) === value
  } catch {
    return false
  }
}

/**
 * Reads a head file. It checks the form only and verifies no signature. It throws `HEAD_FORM` or `HEAD_SCOPES`,
 * in this order: (1) the file: exactly `bytes` and `signatures`, 1 to 16 items of exactly `person`, `key` and
 * `signature` (three texts), each signature at most 32,768 characters; (2) the record: at most 65,536 canonical
 * bytes, exactly 7 keys, `v`, `kind`, the root (a place with no role prefix), `rootTop`, `expires` and `signers`
 * (1 to 16 sorted key log IDs, each one time); (3) each item: its person is a signer and its key is in its one
 * form; (4) the list `scopes` (`HEAD_SCOPES`).
 */
export function decodeHead(file: HeadFile): ScopeHead {
  if (!keys(file, ['bytes', 'signatures'])) throw new Error(HEAD_FORM)
  const items: unknown = file.signatures
  if (!Array.isArray(items) || items.length < 1 || items.length > SCOPE_LIMITS.headSignatures)
    throw new Error(HEAD_FORM)
  for (let i = 0; i < items.length; i++) {
    const item: unknown = items[i]
    if (
      !keys(item, ['person', 'key', 'signature']) ||
      typeof item.person !== 'string' ||
      typeof item.key !== 'string' ||
      typeof item.signature !== 'string' ||
      item.signature.length > SCOPE_LIMITS.signatureChars
    )
      throw new Error(HEAD_FORM)
  }
  const r = canonical(file.bytes, SCOPE_LIMITS.recordBytes)
  if (
    !keys(r, HEAD_KEYS) ||
    r.v !== 1 ||
    r.kind !== 'scope-head' ||
    !rootForm(r.root) ||
    readerOf(r.root.project) !== 'plain' ||
    (r.rootTop !== null && !statement(r.rootTop)) ||
    !isScopeTime(r.expires) ||
    !persons(r.signers, SCOPE_LIMITS.headSignatures)
  )
    throw new Error(HEAD_FORM)
  const signers = r.signers
  for (const item of items as ReleaseSignature[])
    if (!signers.includes(item.person) || !keyForm(item.key)) throw new Error(HEAD_FORM)
  if (!scopesForm(r.scopes)) throw new Error(HEAD_SCOPES)
  return r as unknown as ScopeHead
}

/** The canonical bytes of a head record. It checks nothing. */
export function encodeHead(head: ScopeHead): Uint8Array {
  return encodeRecord({
    v: head.v,
    kind: head.kind,
    root: rootValue(head.root),
    rootTop: head.rootTop,
    scopes: head.scopes.map((s) => ({ project: s.project, branch: s.branch, tip: s.tip, delegateTop: s.delegateTop })),
    expires: head.expires,
    signers: [...head.signers],
  })
}

// ------------------------------------------------------------------ the root file

const BOOTSTRAP_KEYS = ['v', 'project', 'branch', 'first', 'logs'] as const

/** The bytes of a base64 text in its one form (standard alphabet, with padding), or undefined. */
function fromBase64(text: unknown): Uint8Array | undefined {
  if (typeof text !== 'string' || !text.length || text.length > MAX_ENTRY_TEXT) return undefined
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return undefined
  let binary: string
  try {
    binary = atob(text)
  } catch {
    return undefined
  }
  return btoa(binary) === text ? Uint8Array.from(binary, (c) => c.charCodeAt(0)) : undefined
}

/** A signature text in its one form, of at most 32,768 characters. */
const oneForm = (s: unknown) => typeof s === 'string' && s.length <= MAX_SIGNATURE_TEXT && signatureForm(s)

/** What `loadBootstrap` gives: the pin of the root and the verified first entry of each key log, in file order. */
export interface LoadedBootstrap {
  pin: { project: string; branch: string; first: OwnerPolicy }
  logs: LogState[]
}

/**
 * Reads a root file. It throws the text of the first group of rules that fails, in this order:
 * (1) `ROOT_FILE_FORM`: canonical bytes, exactly the keys `v`, `project`, `branch`, `first` and `logs`, `v` 1,
 * two names, and `first` the content of a valid first policy (no `id`, `version` or `chain`);
 * (2) `SCOPE_ROLE`: the project has a role prefix (`readerOf` is not `plain`);
 * (3) `ROOT_HEAD_SIGNERS`: `first` names no head signers;
 * (4) `ROOT_FILE_LOGS`: `logs` is a list of at most 32 items of exactly `bytes` (base64 in its one form) and
 * `signatures` (texts in the one form of a signature, strictly ascending by their UTF-8 bytes, so each text one
 * time); each item is a valid key log of one entry
 * (`verifyLog`); the persons are strictly ascending and are exactly the owners and the head signers of `first`.
 * The chain of the root is `policyId(first)`: no field names it.
 */
export async function loadBootstrap(bytes: Uint8Array): Promise<LoadedBootstrap> {
  const r = canonical(bytes, Number.MAX_SAFE_INTEGER)
  if (
    !keys(r, BOOTSTRAP_KEYS) ||
    r.v !== 1 ||
    !name(r.project) ||
    !name(r.branch) ||
    !object(r.first) ||
    Object.hasOwn(r.first, 'version') ||
    Object.hasOwn(r.first, 'chain') ||
    policyProblem(r.first) !== undefined
  )
    throw new Error(ROOT_FILE_FORM)
  if (readerOf(r.project) !== 'plain') throw new Error(SCOPE_ROLE)
  const first = r.first as PolicyContent
  if (first.headSigners === undefined) throw new Error(ROOT_HEAD_SIGNERS)
  const list: unknown = r.logs
  if (!Array.isArray(list) || list.length > SCOPE_LIMITS.rootLogs) throw new Error(ROOT_FILE_LOGS)
  // Every form first, then the work of the signatures.
  const entries: { bytes: Uint8Array; signatures: string[] }[] = []
  for (const item of list as unknown[]) {
    if (
      !keys(item, ['bytes', 'signatures']) ||
      !Array.isArray(item.signatures) ||
      item.signatures.length > MAX_ENTRY_SIGNATURES
    )
      throw new Error(ROOT_FILE_LOGS)
    const entry = fromBase64(item.bytes)
    const signatures = item.signatures as unknown[]
    // One root, one byte string: the signatures of an item are strictly ascending by their UTF-8 bytes.
    if (entry === undefined || !signatures.every(oneForm) || !ascending(signatures as string[]))
      throw new Error(ROOT_FILE_LOGS)
    entries.push({ bytes: entry, signatures: signatures as string[] })
  }
  const wanted = [...first.owners, ...first.headSigners.owners].toSorted(compareUtf8)
  if (entries.length !== wanted.length) throw new Error(ROOT_FILE_LOGS)
  const logs: LogState[] = []
  for (let i = 0; i < entries.length; i++) {
    const result = await verifyLog([entries[i]!])
    if (result.status !== 'valid' || result.state.person !== wanted[i]) throw new Error(ROOT_FILE_LOGS)
    if (first.forbidGuardians !== false && hasGuardianHistory(result.state)) throw new Error(ROOT_FILE_LOGS)
    logs.push(result.state)
  }
  const policy = await readOwnerPolicy({ ...content(first), id: await policyId(first) })
  return { pin: { project: r.project, branch: r.branch, first: policy }, logs }
}

/**
 * The canonical bytes of a root file. It writes the signatures of each log item in ascending order of their UTF-8
 * bytes, the one order that `loadBootstrap` takes. It checks nothing else: a text two times stays two times.
 */
export function encodeBootstrap(bootstrap: RootBootstrap): Uint8Array {
  return encodeRecord({
    v: bootstrap.v,
    project: bootstrap.project,
    branch: bootstrap.branch,
    first: content(bootstrap.first),
    logs: bootstrap.logs.map((log) => ({ bytes: log.bytes, signatures: log.signatures.toSorted(compareUtf8) })),
  })
}

const LOWER_HEX = /^(?:[0-9a-f]{2})+$/

/**
 * Decodes a lower-case hex text of even length into a fresh byte array. Never returns a shared array, so a caller
 * cannot change bytes that another call reads. Refuses any other value with `ROOT_BOOTSTRAP_HEX`.
 */
export function decodeBootstrapHex(text: string): Uint8Array {
  if (typeof text !== 'string' || !LOWER_HEX.test(text)) throw new Error(ROOT_BOOTSTRAP_HEX)
  const bytes = new Uint8Array(text.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/** Decodes a root file hex text fresh and loads it with `loadBootstrap`. */
export async function loadBootstrapHex(text: string): Promise<LoadedBootstrap> {
  return loadBootstrap(decodeBootstrapHex(text))
}
