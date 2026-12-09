/**
 * GENERATED CODE - DO NOT MODIFY
 */
import { type ValidationResult, BlobRef } from '@atproto/lexicon'
import { CID } from 'multiformats/cid'
import { validate as _validate } from '../../../lexicons.js'
import {
  type $Typed,
  is$typed as _is$typed,
  type OmitKey,
} from '../../../util.js'

const is$typed = _is$typed,
  validate = _validate
const id = 'dev.trustlab.receipt'

export interface Main {
  $type: 'dev.trustlab.receipt'
  /** DID of the publisher whose head was observed. */
  did: string
  stream: string
  seq: number
  /** CID of the publisher's head record. */
  headCid: string
  /** CID of the publisher's signed repo commit that contained the head. */
  commitCid: string
  /** Time the witness observed the publisher's commit. */
  observedAt: string
  [k: string]: unknown
}

const hashMain = 'main'

export function isMain<V>(v: V) {
  return is$typed(v, id, hashMain)
}

export function validateMain<V>(v: V) {
  return validate<Main & V>(v, id, hashMain, true)
}

export {
  type Main as Record,
  isMain as isRecord,
  validateMain as validateRecord,
}
