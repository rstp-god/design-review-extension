import * as z from 'zod/mini'
import { sendRuntimeMessage } from '@/services/chrome/runtime'
import { sendTabMessage } from '@/services/chrome/tabs'
import {
  issueDraftSchema,
  issueSchema,
  nonEmptyString,
  nonNegativeInt,
  reviewSessionSchema,
  sessionScopeSchema,
  sessionSummarySchema,
  severitySchema,
  storageUsageSchema,
} from './schemas'

/**
 * The only wire contract between popup, background and content script. Every message is a
 * member of `messages`; payloads and replies are validated with Zod on both ends.
 *
 * Direction:
 * - popup / command → background: `review/start`, `review/stop`, `session/*`, `storage/usage`
 * - content → background: `capture/visible`
 * - background → content (via `tabs.sendMessage`): `review/open`, `review/status`, `review/close`
 */
export const MESSAGE_TIMEOUT_MS = 5_000

/** Isolated issue form: every port message is validated on receipt, like runtime messages. */
export const issueFormPortSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('register'),
    token: nonEmptyString(),
    severity: severitySchema,
    styles: z.optional(z.record(z.string(), z.string())),
    text: z.optional(z.string()),
    theme: z.string(),
  }),
  z.object({ type: z.literal('registered') }),
  z.object({ type: z.literal('heartbeat') }),
  z.object({ type: z.literal('claim'), token: nonEmptyString() }),
  z.object({
    type: z.literal('config'),
    severity: severitySchema,
    styles: z.optional(z.record(z.string(), z.string())),
    text: z.optional(z.string()),
    theme: z.string(),
  }),
  z.object({
    type: z.literal('submit'),
    text: z.string().check(z.trim(), z.minLength(1)),
    severity: severitySchema,
  }),
  z.object({ type: z.literal('cancel') }),
  z.object({ type: z.literal('result'), ok: z.boolean() }),
  z.object({ type: z.literal('missing'), value: z.boolean() }),
])
export const ISSUE_FORM_PORT = 'issue-form'
export type IssueFormPortMessage = z.infer<typeof issueFormPortSchema>

const tabIdSchema = nonNegativeInt()
const okSchema = z.object({ ok: z.literal(true) })
const emptySchema = z.object({})
const reportTargetSchema = z.object({ sessionId: nonEmptyString() })
const reportFormatSchema = z.enum(['html', 'pdf'])
const reportImageSchema = z.nullable(
  z.string().check(z.regex(/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/)),
)

const migrationTabSchema = z.object({
  tabId: tabIdSchema,
  tabUrl: nonEmptyString(),
  toScope: sessionScopeSchema,
})
const migrationPreviewSchema = z.nullable(
  z.union([
    z.object({ status: z.literal('file') }),
    z.object({
      status: z.literal('ready'),
      source: reviewSessionSchema,
      issueCount: nonNegativeInt(),
      siblings: z.array(z.object({ path: nonEmptyString(), issueCount: nonNegativeInt() })),
      targets: z.array(
        z.object({
          path: z.nullable(nonEmptyString()),
          issueCount: nonNegativeInt(),
          existingIssues: z.nullable(nonNegativeInt()),
        }),
      ),
      token: nonEmptyString(),
      tokenWithSiblings: nonEmptyString(),
    }),
  ]),
)

export type ReportFormat = z.infer<typeof reportFormatSchema>

export function parseReportFormat(value: string | null): ReportFormat | undefined {
  return reportFormatSchema.safeParse(value).data
}

function define<Request extends z.ZodMiniType, Response extends z.ZodMiniType>(
  request: Request,
  response: Response,
) {
  return { request, response }
}

export const messages = {
  'review/start': define(z.object({ tabId: tabIdSchema }), okSchema),
  'review/stop': define(z.object({ tabId: tabIdSchema }), okSchema),
  'review/open': define(
    z.object({ scope: sessionScopeSchema, session: z.nullable(sessionSummarySchema) }),
    okSchema,
  ),
  'review/migrated': define(
    z.object({
      origin: nonEmptyString(),
      toScope: sessionScopeSchema,
      sourceKeys: z.array(nonEmptyString()),
      targetKeys: z.array(nonEmptyString()),
    }),
    okSchema,
  ),
  'review/status': define(emptySchema, z.object({ active: z.boolean() })),
  'review/close': define(emptySchema, okSchema),
  'session/get': define(
    z.object({ scope: sessionScopeSchema, key: nonEmptyString() }),
    z.nullable(sessionSummarySchema),
  ),
  'session/migrate/preview': define(migrationTabSchema, migrationPreviewSchema),
  'session/migrate': define(
    z.object({
      ...migrationTabSchema.shape,
      includeSiblings: z.boolean(),
      token: nonEmptyString(),
    }),
    z.union([
      z.object({ status: z.literal('stale'), preview: migrationPreviewSchema }),
      z.object({
        status: z.literal('migrated'),
        sessionIds: z.array(nonEmptyString()),
        settingsSaved: z.boolean(),
      }),
    ]),
  ),
  'session/scope/set': define(
    z.object({ scope: sessionScopeSchema }),
    z.object({ saved: z.boolean() }),
  ),
  'session/list': define(emptySchema, z.array(sessionSummarySchema)),
  'session/delete': define(z.object({ id: nonEmptyString() }), okSchema),
  'session/deleteAll': define(emptySchema, okSchema),
  'storage/usage': define(emptySchema, storageUsageSchema),
  'report/open': define(
    z.object({ ...reportTargetSchema.shape, format: z.optional(reportFormatSchema) }),
    okSchema,
  ),
  'report/get': define(
    reportTargetSchema,
    z.nullable(z.object({ session: reviewSessionSchema, issues: z.array(issueSchema) })),
  ),
  'report/images': define(
    z.object({
      ...reportTargetSchema.shape,
      issueId: nonEmptyString(),
      originalShots: z.optional(issueSchema.shape.shots),
    }),
    z.object({ crop: reportImageSchema, viewport: reportImageSchema }),
  ),
  /** Screenshot of the sender's tab (spec F5.4); the sender must be the active tab of its window. */
  'capture/visible': define(
    emptySchema,
    z.object({ dataUrl: z.string().check(z.startsWith('data:image/')) }),
  ),
  'issue/create': define(
    z.object({
      operationId: nonEmptyString(),
      scope: sessionScopeSchema,
      expectedSessionId: z.nullable(nonEmptyString()),
      expectedNumber: z.int().check(z.positive()),
      draft: issueDraftSchema,
      crop: z.string().check(z.startsWith('data:image/webp;base64,')),
      viewport: z.string().check(z.startsWith('data:image/webp;base64,')),
    }),
    z.union([
      z.object({ status: z.literal('created'), issue: issueSchema, summary: sessionSummarySchema }),
      z.object({ status: z.literal('conflict'), nextNumber: z.int().check(z.positive()) }),
    ]),
  ),
  'issue/list': define(z.object({ sessionId: nonEmptyString() }), z.array(issueSchema)),
  'issue/crop': define(
    z.object({ sessionId: nonEmptyString(), issueId: nonEmptyString() }),
    z.nullable(z.string().check(z.startsWith('data:image/webp;base64,'))),
  ),
  'issue/update': define(
    z.object({
      sessionId: nonEmptyString(),
      issueId: nonEmptyString(),
      text: z.string().check(z.trim(), z.minLength(1)),
      severity: severitySchema,
    }),
    sessionSummarySchema,
  ),
  'issue/delete': define(
    z.object({ sessionId: nonEmptyString(), issueId: nonEmptyString() }),
    sessionSummarySchema,
  ),
} as const

export type MessageType = keyof typeof messages
export type RequestOf<T extends MessageType> = z.output<(typeof messages)[T]['request']>
export type ResponseOf<T extends MessageType> = z.output<(typeof messages)[T]['response']>
export type Message = { [T in MessageType]: { type: T; payload: RequestOf<T> } }[MessageType]

export type MessageErrorCode =
  | 'timeout'
  | 'no-receiver'
  | 'invalid-request'
  | 'invalid-response'
  | 'handler-failed'

export class MessageError extends Error {
  readonly code: MessageErrorCode

  constructor(code: MessageErrorCode, message: string) {
    super(message)
    this.name = 'MessageError'
    this.code = code
  }
}

export function isMessageType(type: string): type is MessageType {
  return Object.hasOwn(messages, type)
}

const wireSchema = z.object({ type: z.string(), payload: z.unknown() })

const replySchema = z.union([
  z.object({ ok: z.literal(true), data: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
])

export type Reply = z.infer<typeof replySchema>

type Transport = (wire: { type: string; payload: unknown }) => Promise<unknown>

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function request<T extends MessageType>(
  transport: Transport,
  type: T,
  payload: RequestOf<T>,
  timeoutMs: number,
): Promise<ResponseOf<T>> {
  const definition = messages[type]
  const parsedRequest = definition.request.safeParse(payload)
  if (!parsedRequest.success) {
    throw new MessageError('invalid-request', `${type}: ${parsedRequest.error.message}`)
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new MessageError('timeout', `${type}: no reply within ${timeoutMs} ms`))
    }, timeoutMs)
  })

  let raw: unknown
  try {
    raw = await Promise.race([
      transport({ type, payload: parsedRequest.data }).catch((error: unknown) => {
        throw new MessageError('no-receiver', `${type}: ${errorText(error)}`)
      }),
      timeout,
    ])
  } finally {
    clearTimeout(timer)
  }

  if (raw === undefined) throw new MessageError('no-receiver', `${type}: nobody answered`)

  const reply = replySchema.safeParse(raw)
  if (!reply.success) throw new MessageError('invalid-response', `${type}: malformed reply`)
  if (!reply.data.ok) {
    throw new MessageError(
      'handler-failed',
      `${type}: ${reply.data.error.code}: ${reply.data.error.message}`,
    )
  }

  const data = definition.response.safeParse(reply.data.data)
  if (!data.success) throw new MessageError('invalid-response', `${type}: ${data.error.message}`)
  return data.data as ResponseOf<T>
}

export interface SendOptions {
  timeoutMs?: number
}

/** Popup / content → background. */
export function sendToBackground<T extends MessageType>(
  type: T,
  payload: RequestOf<T>,
  options: SendOptions = {},
): Promise<ResponseOf<T>> {
  return request(sendRuntimeMessage, type, payload, options.timeoutMs ?? MESSAGE_TIMEOUT_MS)
}

/** Background → content script of a tab. */
export function sendToTab<T extends MessageType>(
  tabId: number,
  type: T,
  payload: RequestOf<T>,
  options: SendOptions = {},
): Promise<ResponseOf<T>> {
  return request(
    (wire) => sendTabMessage(tabId, wire),
    type,
    payload,
    options.timeoutMs ?? MESSAGE_TIMEOUT_MS,
  )
}

export type MessageHandlers = {
  [T in MessageType]?: (
    payload: RequestOf<T>,
    sender: chrome.runtime.MessageSender,
  ) => ResponseOf<T> | Promise<ResponseOf<T>>
}

type AnyHandler = (payload: unknown, sender: chrome.runtime.MessageSender) => unknown

/**
 * Builds a `chrome.runtime.onMessage` listener. Returns `false` for messages that are not ours or
 * that this context does not handle, so the channel closes and the sender sees "no receiver".
 * Handlers run after validation; their result is validated too before it goes on the wire.
 */
export function createMessageListener(handlers: MessageHandlers) {
  return (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (reply: Reply) => void,
  ): boolean => {
    const wire = wireSchema.safeParse(message)
    if (!wire.success || !isMessageType(wire.data.type)) return false

    const type = wire.data.type
    const handler = handlers[type] as AnyHandler | undefined
    if (!handler) return false

    const definition = messages[type]
    const parsed = definition.request.safeParse(wire.data.payload)
    if (!parsed.success) {
      sendResponse({
        ok: false,
        error: { code: 'invalid-request', message: parsed.error.message },
      })
      return true
    }

    void (async () => {
      try {
        const result = await handler(parsed.data, sender)
        const validated = definition.response.safeParse(result)
        if (!validated.success) {
          sendResponse({
            ok: false,
            error: { code: 'invalid-response', message: validated.error.message },
          })
          return
        }
        sendResponse({ ok: true, data: validated.data })
      } catch (error) {
        sendResponse({ ok: false, error: { code: 'handler-failed', message: errorText(error) } })
      }
    })()

    return true
  }
}
