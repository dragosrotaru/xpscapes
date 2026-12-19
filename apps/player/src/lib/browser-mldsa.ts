import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { provideMldsa44 } from '@xpscapes/protocol/sshsig'

// Each browser entry imports this module once. The SSH reader checks Ed25519 and chooses
// native ML-DSA first. The OpenSSH context is separate from the signed bytes.
provideMldsa44((publicKey, message, signature, context) => ml_dsa44.verify(signature, message, publicKey, { context }))
