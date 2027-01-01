/**
 * DSH Purge Session — browser half.
 *
 * Adds a "Delete session" action to a Session's context menu in the left
 * sidebar. The action asks for confirmation and then calls the Host route this
 * bundle registers.
 *
 * The bundle imports no DeepSeek Harness package: a profile-installed bundle
 * cannot resolve `@deepseek-ai/*`. React and the store helper come from the
 * browser's module table, whose seeded entries need no manifest declaration.
 *
 * This file must compile to a CLASSIC SCRIPT: `dsh-client-modules` serves every
 * plugin client bundle as one concatenated script (`buildComboScript`), so a
 * top-level `import` or `export` would not be a module boundary — it would be a
 * syntax error in the middle of the combined bundle. TypeScript enforces that
 * here: with no import/export statement, `moduleDetection: auto` classifies
 * this file as a script and emits it unchanged in shape.
 *
 * The action is contributed through `ctx.contextMenus.register()`, the same
 * service the built-in Session actions use. That path renders the item with the
 * host's own MenuItemButton — the host's font size, spacing, icon slot and
 * danger treatment — instead of a hand-rolled button. The action reuses the
 * shipped `workspace.delete` icon key, so the glyph is the host's own trash
 * icon and no new icon registration is needed.
 *
 * The confirmation lives in the frame-wide `shell.overlay` layer, NOT inside the
 * menu. The shared menu surface is an isolated stacking context and the menu
 * unmounts its rows when it closes, so a dialog rendered inside a menu row
 * could neither escape the menu's stacking context nor outlive the menu.
 */

window.__ModuleLoader__.load({
  id: '@dinhdev666/dsh-purge-session',
  factory(require: (id: string) => unknown) {
    const React = require('react') as typeof import('react')
    const h = React.createElement
    const { defineStore } = require('@deepseek-ai/dsh-client-store') as {
      defineStore(definition: unknown): PurgeRequestHandle
    }

    /** Exact route below `/api` that serves one purge request. */
    const PURGE_ROUTE = 'api/dsh-purge-session/purge'

    /** Exact route below `/api` that reports what a purge would remove. */
    const PREVIEW_ROUTE = 'api/dsh-purge-session/preview'

    /** Client-side guards so a wedged Host cannot leave the dialog busy forever. */
    const PREVIEW_TIMEOUT_MS = 10_000
    const PURGE_TIMEOUT_MS = 600_000

    /** The plugin's locale namespace. */
    const NS = 'dshPurgeSession'

    /**
     * The icon key the host already registers for a delete action
     * (`@deepseek-ai/dsh-client-ui-workspace` registers it as the trash glyph).
     * Reusing it keeps the glyph identical to the host's own delete item.
     */
    const ICON_KEY = 'workspace.delete'

    /**
     * One dictionary of UI copy, keyed by the message ids the namespace uses.
     */
    interface Dictionary {
      'menu.deleteSession': string
      'confirm.title': string
      'confirm.description': string
      'confirm.descriptionUntitled': string
      'confirm.id': string
      'confirm.subagents.one': string
      'confirm.subagents.other': string
      'confirm.action': string
      'confirm.cancel': string
      'confirm.close': string
      'confirm.pending': string
      'notice.deleted': string
      'notice.partial.one': string
      'notice.partial.other': string
      'notice.failed': string
      'error.unknown': string
      'error.network': string
    }

    /** One message argument bag passed to a translated string. */
    interface MessageArgs {
      title?: string
      message?: string
      count?: number
    }

    /** One notice callback, shared by the menu service and the overlay slot. */
    type Notify = (text: string, success: boolean) => void

    /** The session identity and raw title carried by a Session menu target. */
    interface SessionTarget {
      sessionId: string
      displayTitle?: string
    }

    /** A locale-bound translator. */
    type Translate = (key: keyof Dictionary, args?: MessageArgs) => string

    /** One node the dialog renders, as React types it. */
    type DialogNode = React.ReactNode

    /** The Host's answer to one purge request, mirroring the Host's contract. */
    interface PurgeAnswer {
      ok?: boolean
      error?: string
      /** Client-side classification when the Host could not be reached at all. */
      code?: 'network'
      descendants?: { id: string; ok?: boolean }[]
    }

    /** The Host's answer to one preview request: only the count is read. */
    interface PreviewAnswer {
      ok?: boolean
      total?: number
    }

    /** The draft state one pending confirmation holds. */
    interface PurgeRequestState {
      sessionId: string | undefined
      displayTitle: string | undefined
    }

    /** The store instance the menu action writes and the overlay reads. */
    interface PurgeRequestInstance {
      actions: {
        request(value: SessionTarget): void
        settle(): void
      }
    }

    /** The handle `defineStore` returns: a spec plus a factory, not live state. */
    interface PurgeRequestHandle {
      spec: unknown
      create(): PurgeRequestInstance
    }

    /**
     * The dictionaries. Every language the Harness ships — `zh`, `en`, `ja`,
     * `es`, `fr`, `de`, `ru`, `pt` — plus `vi` from the community Vietnamese
     * pack, mirroring `dsh-client-ui-workspace`'s own `locale.register(NS,
     * {zh,en,ja,es,fr,de,ru,pt})` set.
     *
     * The wording follows the Harness's own terms for the same operations, so
     * the menu reads as part of the product. Verified against the shipped
     * ui-workspace dictionary: session is 会话 / session / セッション / sesión /
     * session / Sitzung / сеанс / sessão / phiên, and the `{title}` placeholder
     * is kept exactly as the host's own confirm dialogs use it.
     *
     * Two keys carry a variant rather than a clever placeholder:
     *
     * - `confirm.descriptionUntitled` is the same sentence with no name to
     *   quote. A session that was never titled reaches this dialog with a blank
     *   title (the host's own row passes `row.title`, which is undefined or
     *   empty until the first title is generated), and `“{title}”` then rendered
     *   as a bare pair of quotes. Falling back to the session id would print a
     *   UUID inside the quotes, which names nothing the user recognizes, so the
     *   sentence drops the name and the dialog identifies the session by its id
     *   in a separate, dimmed line instead.
     * - `confirm.subagents.one` / `.other` are the host's own plural split
     *   (`sessions.count.one/.other` in ui-workspace). One nested session must
     *   not read as "1 subagent session(s)".
     */
    const DICTIONARIES: Record<string, Dictionary> = {
      en: {
        'menu.deleteSession': 'Delete session',
        'confirm.title': 'Delete this session?',
        'confirm.description': '“{title}” and its entire conversation history will be permanently deleted. This cannot be undone.',
        'confirm.descriptionUntitled': 'This session and its entire conversation history will be permanently deleted. This cannot be undone.',
        'confirm.id': 'Session ID',
        'confirm.subagents.one': '{count} subagent session started by this session will be deleted with it. This cannot be undone.',
        'confirm.subagents.other': '{count} subagent sessions started by this session will be deleted with it. This cannot be undone.',
        'confirm.action': 'Delete',
        'confirm.cancel': 'Cancel',
        'confirm.close': 'Close',
        'confirm.pending': 'Deleting...',
        'notice.deleted': 'Session deleted.',
        'notice.partial.one': 'Session deleted, but {count} subagent session could not be removed: {message}',
        'notice.partial.other': 'Session deleted, but {count} subagent sessions could not be removed: {message}',
        'notice.failed': 'Could not delete the session: {message}',
        'error.unknown': 'The session could not be deleted.',
        'error.network': 'Could not reach the Host. Check your connection and try again.',
      },
      zh: {
        'menu.deleteSession': '删除会话',
        'confirm.title': '删除此会话?',
        'confirm.description': '“{title}”及其全部对话历史将被永久删除。此操作无法撤销。',
        'confirm.descriptionUntitled': '此会话及其全部对话历史将被永久删除。此操作无法撤销。',
        'confirm.id': '会话 ID',
        'confirm.subagents.one': '该会话启动的 {count} 个智能体子会话也将被一并删除。此操作无法撤销。',
        'confirm.subagents.other': '该会话启动的 {count} 个智能体子会话也将被一并删除。此操作无法撤销。',
        'confirm.action': '删除',
        'confirm.cancel': '取消',
        'confirm.close': '关闭',
        'confirm.pending': '正在删除...',
        'notice.deleted': '会话已删除。',
        'notice.partial.one': '会话已删除，但有 {count} 个智能体子会话无法删除：{message}',
        'notice.partial.other': '会话已删除，但有 {count} 个智能体子会话无法删除：{message}',
        'notice.failed': '无法删除该会话：{message}',
        'error.unknown': '无法删除该会话。',
        'error.network': '无法连接到 Host。请检查网络连接后重试。',
      },
      ja: {
        'menu.deleteSession': 'セッションを削除',
        'confirm.title': 'このセッションを削除しますか?',
        'confirm.description': '「{title}」とその会話履歴はすべて完全に削除されます。この操作は元に戻せません。',
        'confirm.descriptionUntitled': 'このセッションとその会話履歴はすべて完全に削除されます。この操作は元に戻せません。',
        'confirm.id': 'セッション ID',
        'confirm.subagents.one': 'このセッションが起動した {count} 件のサブエージェントセッションも一緒に削除されます。この操作は元に戻せません。',
        'confirm.subagents.other': 'このセッションが起動した {count} 件のサブエージェントセッションも一緒に削除されます。この操作は元に戻せません。',
        'confirm.action': '削除',
        'confirm.cancel': 'キャンセル',
        'confirm.close': '閉じる',
        'confirm.pending': '削除中...',
        'notice.deleted': 'セッションを削除しました。',
        'notice.partial.one': 'セッションを削除しましたが、{count} 件のサブエージェントセッションを削除できませんでした: {message}',
        'notice.partial.other': 'セッションを削除しましたが、{count} 件のサブエージェントセッションを削除できませんでした: {message}',
        'notice.failed': 'セッションを削除できませんでした: {message}',
        'error.unknown': 'セッションを削除できませんでした。',
        'error.network': 'Host に接続できませんでした。接続を確認して、もう一度お試しください。',
      },
      es: {
        'menu.deleteSession': 'Eliminar sesión',
        'confirm.title': '¿Eliminar esta sesión?',
        'confirm.description': '«{title}» y todo su historial de conversación se eliminarán de forma permanente. Esto no se puede deshacer.',
        'confirm.descriptionUntitled': 'Esta sesión y todo su historial de conversación se eliminarán de forma permanente. Esto no se puede deshacer.',
        'confirm.id': 'ID de sesión',
        'confirm.subagents.one': '{count} sesión de subagente iniciada por esta sesión también se eliminará. Esto no se puede deshacer.',
        'confirm.subagents.other': '{count} sesiones de subagente iniciadas por esta sesión también se eliminarán. Esto no se puede deshacer.',
        'confirm.action': 'Eliminar',
        'confirm.cancel': 'Cancelar',
        'confirm.close': 'Cerrar',
        'confirm.pending': 'Eliminando...',
        'notice.deleted': 'Sesión eliminada.',
        'notice.partial.one': 'Sesión eliminada, pero no se pudo eliminar {count} sesión de subagente: {message}',
        'notice.partial.other': 'Sesión eliminada, pero no se pudieron eliminar {count} sesiones de subagente: {message}',
        'notice.failed': 'No se pudo eliminar la sesión: {message}',
        'error.unknown': 'No se pudo eliminar la sesión.',
        'error.network': 'No se pudo contactar con el Host. Comprueba tu conexión e inténtalo de nuevo.',
      },
      fr: {
        'menu.deleteSession': 'Supprimer la session',
        'confirm.title': 'Supprimer cette session ?',
        'confirm.description': '« {title} » et l\'intégralité de son historique de conversation seront définitivement supprimés. Cette action est irréversible.',
        'confirm.descriptionUntitled': 'Cette session et l\'intégralité de son historique de conversation seront définitivement supprimés. Cette action est irréversible.',
        'confirm.id': 'ID de session',
        'confirm.subagents.one': '{count} session de sous-agent lancée par cette session sera également supprimée. Cette action est irréversible.',
        'confirm.subagents.other': '{count} sessions de sous-agent lancées par cette session seront également supprimées. Cette action est irréversible.',
        'confirm.action': 'Supprimer',
        'confirm.cancel': 'Annuler',
        'confirm.close': 'Fermer',
        'confirm.pending': 'Suppression...',
        'notice.deleted': 'Session supprimée.',
        'notice.partial.one': 'Session supprimée, mais {count} session de sous-agent n\'a pas pu être supprimée : {message}',
        'notice.partial.other': 'Session supprimée, mais {count} sessions de sous-agent n\'ont pas pu être supprimées : {message}',
        'notice.failed': 'Impossible de supprimer la session : {message}',
        'error.unknown': 'Impossible de supprimer la session.',
        'error.network': 'Impossible de joindre le Host. Vérifiez votre connexion et réessayez.',
      },
      de: {
        'menu.deleteSession': 'Sitzung löschen',
        'confirm.title': 'Diese Sitzung löschen?',
        'confirm.description': '„{title}“ und der gesamte Gesprächsverlauf werden endgültig gelöscht. Dies kann nicht rückgängig gemacht werden.',
        'confirm.descriptionUntitled': 'Diese Sitzung und der gesamte Gesprächsverlauf werden endgültig gelöscht. Dies kann nicht rückgängig gemacht werden.',
        'confirm.id': 'Sitzungs-ID',
        'confirm.subagents.one': '{count} von dieser Sitzung gestartete Subagent-Sitzung wird ebenfalls gelöscht. Dies kann nicht rückgängig gemacht werden.',
        'confirm.subagents.other': '{count} von dieser Sitzung gestartete Subagent-Sitzungen werden ebenfalls gelöscht. Dies kann nicht rückgängig gemacht werden.',
        'confirm.action': 'Löschen',
        'confirm.cancel': 'Abbrechen',
        'confirm.close': 'Schließen',
        'confirm.pending': 'Wird gelöscht...',
        'notice.deleted': 'Sitzung gelöscht.',
        'notice.partial.one': 'Sitzung gelöscht, aber {count} Subagent-Sitzung konnte nicht gelöscht werden: {message}',
        'notice.partial.other': 'Sitzung gelöscht, aber {count} Subagent-Sitzungen konnten nicht gelöscht werden: {message}',
        'notice.failed': 'Die Sitzung konnte nicht gelöscht werden: {message}',
        'error.unknown': 'Die Sitzung konnte nicht gelöscht werden.',
        'error.network': 'Der Host ist nicht erreichbar. Prüfe deine Verbindung und versuche es erneut.',
      },
      ru: {
        'menu.deleteSession': 'Удалить сеанс',
        'confirm.title': 'Удалить этот сеанс?',
        'confirm.description': '«{title}» и вся история его разговора будут удалены безвозвратно. Это действие нельзя отменить.',
        'confirm.descriptionUntitled': 'Этот сеанс и вся история его разговора будут удалены безвозвратно. Это действие нельзя отменить.',
        'confirm.id': 'ID сеанса',
        'confirm.subagents.one': 'Запущенный этим сеансом {count} сеанс подчинённого агента также будет удалён. Это действие нельзя отменить.',
        'confirm.subagents.other': 'Запущенные этим сеансом {count} сеансов подчинённых агентов также будут удалены. Это действие нельзя отменить.',
        'confirm.action': 'Удалить',
        'confirm.cancel': 'Отмена',
        'confirm.close': 'Закрыть',
        'confirm.pending': 'Удаление...',
        'notice.deleted': 'Сеанс удалён.',
        'notice.partial.one': 'Сеанс удалён, но не удалось удалить {count} сеанс подчинённого агента: {message}',
        'notice.partial.other': 'Сеанс удалён, но не удалось удалить {count} сеансов подчинённых агентов: {message}',
        'notice.failed': 'Не удалось удалить сеанс: {message}',
        'error.unknown': 'Не удалось удалить сеанс.',
        'error.network': 'Не удалось связаться с хостом. Проверьте подключение и повторите попытку.',
      },
      pt: {
        'menu.deleteSession': 'Excluir sessão',
        'confirm.title': 'Excluir esta sessão?',
        'confirm.description': '“{title}” e todo o seu histórico de conversa serão excluídos permanentemente. Isso não pode ser desfeito.',
        'confirm.descriptionUntitled': 'Esta sessão e todo o seu histórico de conversa serão excluídos permanentemente. Isso não pode ser desfeito.',
        'confirm.id': 'ID da sessão',
        'confirm.subagents.one': '{count} sessão de subagente iniciada por esta sessão também será excluída. Isso não pode ser desfeito.',
        'confirm.subagents.other': '{count} sessões de subagente iniciadas por esta sessão também serão excluídas. Isso não pode ser desfeito.',
        'confirm.action': 'Excluir',
        'confirm.cancel': 'Cancelar',
        'confirm.close': 'Fechar',
        'confirm.pending': 'Excluindo...',
        'notice.deleted': 'Sessão excluída.',
        'notice.partial.one': 'Sessão excluída, mas não foi possível excluir {count} sessão de subagente: {message}',
        'notice.partial.other': 'Sessão excluída, mas não foi possível excluir {count} sessões de subagente: {message}',
        'notice.failed': 'Não foi possível excluir a sessão: {message}',
        'error.unknown': 'Não foi possível excluir a sessão.',
        'error.network': 'Não foi possível contactar o Host. Verifique a ligação e tente novamente.',
      },
      // Vietnamese. The Harness's own Vietnamese terminology, matching the
      // community `@dinhdev666/dsh-vi-pack`: a session is a "phiên" (never
      // "phiên chat"), archiving is "Lưu trữ phiên", and a confirmation dialog
      // pairs "Xóa" with "Hủy".
      vi: {
        'menu.deleteSession': 'Xóa phiên',
        'confirm.title': 'Xóa phiên này?',
        'confirm.description': '“{title}” và toàn bộ lịch sử hội thoại của phiên sẽ bị xóa vĩnh viễn. Không thể hoàn tác thao tác này.',
        'confirm.descriptionUntitled': 'Phiên này và toàn bộ lịch sử hội thoại của phiên sẽ bị xóa vĩnh viễn. Không thể hoàn tác thao tác này.',
        'confirm.id': 'ID phiên',
        'confirm.subagents.one': '{count} phiên agent con do phiên này tạo ra cũng sẽ bị xóa theo. Không thể hoàn tác.',
        'confirm.subagents.other': '{count} phiên agent con do phiên này tạo ra cũng sẽ bị xóa theo. Không thể hoàn tác.',
        'confirm.action': 'Xóa',
        'confirm.cancel': 'Hủy',
        'confirm.close': 'Đóng',
        'confirm.pending': 'Đang xóa...',
        'notice.deleted': 'Đã xóa phiên.',
        'notice.partial.one': 'Đã xóa phiên, nhưng không xóa được {count} phiên agent con: {message}',
        'notice.partial.other': 'Đã xóa phiên, nhưng không xóa được {count} phiên agent con: {message}',
        'notice.failed': 'Không thể xóa phiên: {message}',
        'error.unknown': 'Không thể xóa phiên.',
        'error.network': 'Không thể kết nối với Host. Kiểm tra kết nối mạng và thử lại.',
      },
    }

    /**
     * The pending-confirmation store definition. The menu action raises a
     * request; the overlay surface consumes it. Both read the same instance.
     *
     * `defineStore` returns a HANDLE — `{ spec, create }` — not live state: the
     * actions live on the instance that `create()` returns. Reaching for
     * `handle.actions` throws, and since a menu action's `run` is invoked by the
     * shared registry, that throw is swallowed into the generic "could not
     * complete the action" notice and nothing else happens. The caller must
     * therefore hold an instance (see `apply`) and share exactly that one.
     *
     * The state is a plain object rather than `null`: a store action mutates
     * the draft it is handed, so the draft must be an object.
     *
     * @returns the store handle.
     */
    function createPurgeRequestStore(): PurgeRequestHandle {
      return defineStore({
        init: (): PurgeRequestState => ({ sessionId: undefined, displayTitle: undefined }),
        actions: {
          request: (draft: PurgeRequestState, value: SessionTarget) => {
            draft.sessionId = value.sessionId
            draft.displayTitle = value.displayTitle
          },
          settle: (draft: PurgeRequestState) => {
            draft.sessionId = undefined
            draft.displayTitle = undefined
          },
        },
      })
    }

    /**
     * POST one exact route with the session identity as its only argument.
     *
     * Both routes are asked to answer JSON, but this helper never throws on a
     * decode failure: `answer` is `undefined` when the body was not JSON (a
     * proxy error page, an empty 500). Each caller below decides how to turn
     * that and the HTTP status into its own answer.
     *
     * @param route - browser-relative route below `/api`.
     * @param sessionId - Session identity the request is about.
     * @returns the response and its decoded body, with `answer` undefined when it was not JSON.
     */
    async function postRoute(route: string, sessionId: string, timeoutMs: number): Promise<{ response: Response; answer: unknown }> {
      const url = new URL(`${route}?${new URLSearchParams({ sessionId }).toString()}`, document.baseURI)
      const controller = typeof AbortController === 'function' ? new AbortController() : undefined
      let timer: unknown
      try {
        return await Promise.race([
          (async () => {
            const response = await fetch(url.href, { method: 'POST', signal: controller?.signal })
            const answer = await response.json().catch(() => undefined)
            return { response, answer }
          })(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              controller?.abort()
              reject(new Error('request timed out'))
            }, timeoutMs)
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer as Parameters<typeof clearTimeout>[0])
      }
    }

    /**
     * Ask the Host to delete one session.
     *
     * @param sessionId - Session identity to remove.
     * @returns the usable Host answer; a non-JSON body or an HTTP failure without
     * its own `ok: false` answer becomes an `HTTP <status>` failure.
     */
    async function purgeSession(sessionId: string): Promise<PurgeAnswer> {
      let response: Response
      let answer: unknown
      try {
        ({ response, answer } = await postRoute(PURGE_ROUTE, sessionId, PURGE_TIMEOUT_MS))
      } catch {
        // The request never produced an HTTP answer (offline Host, dropped
        // connection). The dialog localizes this code instead of showing the
        // browser's English TypeError text.
        return { ok: false, code: 'network' }
      }
      const parsed = (answer ?? { ok: false, error: `HTTP ${response.status}` }) as PurgeAnswer
      if (!response.ok && parsed.ok !== false) {
        return { ok: false, error: `HTTP ${response.status}` }
      }
      return parsed
    }

    /**
     * Ask the Host what a purge would take with it.
     *
     * The answer decides whether the dialog carries the extra warning, so a Host
     * that does not serve the preview route (an older bundle) simply yields no
     * count and the dialog stays as it was: the preview is an improvement, never
     * a precondition for deleting. A failed request or a malformed answer is
     * deliberately indistinguishable from "no descendants to report".
     *
     * @param sessionId - Session identity the user is about to delete.
     * @returns the descendant count, or `undefined` when it cannot be read.
     */
    async function previewSession(sessionId: string): Promise<number | undefined> {
      const { response, answer } = await postRoute(PREVIEW_ROUTE, sessionId, PREVIEW_TIMEOUT_MS)
      const parsed = answer as PreviewAnswer | undefined
      if (!response.ok || parsed?.ok !== true || typeof parsed.total !== 'number'
        || !Number.isInteger(parsed.total) || parsed.total <= 0) return undefined
      return parsed.total
    }

    /**
     * Keep a click inside the dialog from reaching the page behind it.
     *
     * The dialog is rendered into the frame-wide overlay layer, not into the
     * menu that raised it, so a click that bubbles past the backdrop would land
     * on whatever the overlay sits above.
     */
    const stopPropagation = (event: { stopPropagation(): void }): void => { event.stopPropagation() }

    /** The props one rendered confirmation dialog receives. */
    interface ConfirmDialogProps {
      request: SessionTarget
      t: Translate
      onSettle(): void
      notify: Notify
    }

    /**
     * The confirmation dialog. Own markup, styled with the host theme tokens
     * only, so it follows the application's light and dark themes.
     *
     * @param props - the pending request, the settlement callback, the locale seat, and the notice channel.
     * @returns the dialog element; the overlay callback decides whether a request is pending.
     */
    function ConfirmDialog({ request, t, onSettle, notify }: ConfirmDialogProps): DialogNode {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState<string | null>(null)
      // How many subagent sessions the Host says this purge would take with it.
      // `undefined` means "not asked, or not answered": the dialog then shows no
      // extra line instead of guessing a number.
      const [descendants, setDescendants] = React.useState<number | undefined>(undefined)
      const dialogRef = React.useRef<HTMLDivElement | null>(null)
      const cancelRef = React.useRef<HTMLButtonElement | null>(null)
      // A React state update is asynchronous, so two clicks in the same tick
      // would both see `busy === false` and send two irreversible requests.
      const inflight = React.useRef(false)

      // The menu hands over the row's raw title, which the Host leaves undefined
      // or empty until a title has been generated. That blank is what turned
      // into a bare `“”` in the description; the host's own archive
      // confirmation falls back to the session id there, but a UUID names
      // nothing the user reads in the sidebar. So a blank title selects the
      // title-less sentence and the dialog identifies the session in a
      // separate id line instead.
      const title = (request.displayTitle ?? '').trim()
      const untitled = title === ''

      // Ask before the user decides: a session that started subagents takes them
      // with it, and that belongs in the confirmation, not in the receipt.
      React.useEffect(() => {
        let live = true
        setDescendants(undefined)
        previewSession(request.sessionId).then((total) => {
          if (live && total !== undefined && total > 0) setDescendants(total)
        }, () => { /* an unanswerable preview must not block the purge */ })
        return () => { live = false }
      }, [request.sessionId])

      const close = React.useCallback(() => {
        if (busy) return
        onSettle()
      }, [busy, onSettle])

      // Escape closes the dialog, as it does for every other host dialog.
      React.useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key === 'Escape') close()
        }
        document.addEventListener('keydown', onKeyDown)
        return () => { document.removeEventListener('keydown', onKeyDown) }
      }, [close])

      // Move focus into the dialog so the keyboard reaches its controls, and
      // keep Tab inside it while it is open.
      React.useEffect(() => {
        const root = dialogRef.current
        if (root === null) return
        // Capture the opener before moving focus so closing the dialog returns
        // the keyboard where the user left it (a menu row may have unmounted,
        // so only a still-connected element is restored).
        const previous = document.activeElement as HTMLElement | null
        const first = cancelRef.current ?? root.querySelector<HTMLButtonElement>('button:not([disabled])')
        if (first !== null) first.focus()
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key !== 'Tab') return
          const current = dialogRef.current ?? root
          const focusable = [...current.querySelectorAll<HTMLButtonElement>('button:not([disabled])')]
          if (focusable.length === 0) {
            event.preventDefault()
            current.focus()
            return
          }
          const first = focusable[0] as HTMLButtonElement
          const last = focusable[focusable.length - 1] as HTMLButtonElement
          if (!focusable.includes(document.activeElement as HTMLButtonElement)) {
            event.preventDefault()
            first.focus()
            return
          }
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('keydown', onKeyDown)
          if (previous !== null && previous.isConnected !== false && typeof previous.focus === 'function') previous.focus()
        }
      }, [])

      // Lock background scrolling while the modal owns the frame; restore the
      // page's previous inline value when the dialog unmounts.
      React.useEffect(() => {
        const body = document.body
        if (body === undefined || body === null || body.style === undefined) return
        const previous = body.style.overflow
        body.style.overflow = 'hidden'
        return () => { body.style.overflow = previous }
      }, [])

      // Report a failure in both places the user looks: the dialog keeps it next
      // to the disabled-in-place confirm button, and the notice carries it to
      // the corner of the window. A Host that answers with no error text gets
      // the translated generic sentence rather than a bare English placeholder.
      const fail = (message: string | undefined, code?: 'network') => {
        const reason = message?.trim()
        const translated = code === 'network' ? t('error.network') : t('error.unknown')
        // A Host answer with no error text (undefined, '', or whitespace) must
        // never render a bare placeholder or an empty sentence.
        const text = reason === undefined || reason === '' ? translated : reason
        setError(text)
        notify(reason === undefined || reason === '' ? text : t('notice.failed', { message: reason }), false)
      }

      // A successful purge is announced by the Host, not refreshed from here:
      // the Host emits `api-session/removed`, one of the forwarded Remote
      // events, and the client's Session manager removes the row itself
      // (`handleSessionRemoved` -> `recordMutation` `{ kind: 'remove' }`). Do
      // NOT "also" pull the list afterwards (`sessions.refresh()`): the Host's
      // list is the union of durable logs and the sessions it still holds
      // resident (`session-query`'s `listSessions`), so a pull would put back
      // the row of a session the app still has open in memory — the exact "it
      // only moved to Ungrouped" symptom, recreated by the fix.
      const confirm = () => {
        if (inflight.current) return
        inflight.current = true
        setBusy(true)
        setError(null)
        purgeSession(request.sessionId).then((answer) => {
          inflight.current = false
          setBusy(false)
          if (answer.ok) {
            // The purge reports the descendants it removed; one that survived is
            // said out loud rather than buried in a success notice.
            const failed = (answer.descendants ?? []).filter((entry) => entry.ok === false)
            if (failed.length > 0) {
              // A wide cascade would otherwise put a dozen ids in one toast: the
              // count is the message, the first few ids are the evidence.
              const listed = failed.slice(0, 3).map((entry) => entry.id)
              const ids = failed.length > listed.length ? `${listed.join(', ')}, …` : listed.join(', ')
              const key = failed.length === 1 ? 'notice.partial.one' : 'notice.partial.other'
              notify(t(key, { count: failed.length, message: ids }), false)
            } else {
              notify(t('notice.deleted'), true)
            }
            onSettle()
            return
          }
          fail(answer.error, answer.code)
        }, (reason: unknown) => {
          inflight.current = false
          setBusy(false)
          fail(reason instanceof Error ? reason.message : String(reason))
        })
      }

      return h(
        'div',
        {
          className: 'dsh-purge-session__root',
          // Clicking the backdrop does NOT dismiss the dialog: the action is
          // irreversible, so an accidental click outside must not read as a
          // decision. The Cancel button and Escape both close it.
          onClick: stopPropagation,
        },
        h('div', { className: 'dsh-purge-session__mask', 'aria-hidden': 'true' }),
        h(
          'div',
          {
            ref: dialogRef,
            className: 'dsh-purge-session__dialog',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-busy': busy,
            tabIndex: -1,
            'aria-labelledby': 'dsh-purge-session-title',
            'aria-describedby': ['dsh-purge-session-description', untitled ? 'dsh-purge-session-id' : null, descendants !== undefined ? 'dsh-purge-session-descendants' : null].filter(Boolean).join(' '),
            onClick: stopPropagation,
          },
          h(
            'div',
            { className: 'dsh-purge-session__header' },
            h(
              'h2',
              { className: 'dsh-purge-session__title', id: 'dsh-purge-session-title' },
              t('confirm.title'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-purge-session__close',
                'aria-label': t('confirm.close'),
                disabled: busy,
                onClick: close,
              },
              '×',
            ),
          ),
          // The description names the session when it has a name, and states the
          // same consequence without one when it does not. The id line under it
          // is what stands in for the missing name: the same identifier the
          // Session menu offers to copy, shown in the code font and trimmed with
          // an ellipsis because a UUID outruns the dialog width.
          h(
            'div',
            { className: 'dsh-purge-session__intro' },
            h(
              'p',
              { className: 'dsh-purge-session__description', id: 'dsh-purge-session-description' },
              untitled ? t('confirm.descriptionUntitled') : t('confirm.description', { title }),
            ),
            untitled ? h(
              'p',
              { className: 'dsh-purge-session__meta', id: 'dsh-purge-session-id' },
              h('span', { className: 'dsh-purge-session__meta-label' }, t('confirm.id')),
              h(
                'code',
                { className: 'dsh-purge-session__meta-value', title: request.sessionId },
                request.sessionId,
              ),
            ) : null,
            // Only when the Host counted descendants: a session that started no
            // subagent says nothing extra, so the common case stays one sentence.
            descendants === undefined ? null : h(
              'p',
              { className: 'dsh-purge-session__description dsh-purge-session__descendants', id: 'dsh-purge-session-descendants' },
              t(descendants === 1 ? 'confirm.subagents.one' : 'confirm.subagents.other', { count: descendants }),
            ),
          ),
          error === null && !busy ? null : h(
            'div',
            { className: 'dsh-purge-session__body' },
            busy ? h('p', { className: 'dsh-purge-session__pending', role: 'status' }, t('confirm.pending')) : null,
            error === null ? null : h(
              'p',
              { className: 'dsh-purge-session__error', role: 'alert' },
              error,
            ),
          ),
          h(
            'div',
            { className: 'dsh-purge-session__footer' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-purge-session__button',
                ref: cancelRef,
                disabled: busy,
                onClick: close,
              },
              t('confirm.cancel'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-purge-session__button dsh-purge-session__button--danger',
                disabled: busy,
                onClick: confirm,
              },
              t('confirm.action'),
            ),
          ),
        ),
      )
    }

    /**
     * The plugin's own styles, injected once and removed when the plugin unloads.
     *
     * Every metric and colour here is copied from the shipped dialog and button
     * rules the Harness itself renders for its confirmation dialogs (the
     * content-hashed `dsh-web-frontend/dist/assets/*.css` shell plus the
     * `Modal`/`Button` module rules), so this dialog sits beside them unchanged
     * in both themes:
     *
     * - no `--dsw-alias-bg-overlay` token exists in the shipped theme, so a
     *   dialog painted with it fell back to white and stayed white in dark mode;
     *   the surface is `--dsw-alias-bg-layer-2` with `--dsw-radius-panel`;
     * - the mask is `--dsw-alias-bg-mask-1` over `--dsw-mask-blur`;
     * - the header is 22px/14px/12px/24px padding with a 16px/24px title, the
     *   description 14px/22px in `label-secondary`, the body 12px/18px;
     * - the buttons are the host's 36px outline buttons with a 72px minimum
     *   width, and the destructive one takes `state-error-primary` only while it
     *   is enabled, exactly like the built-in Workspace delete dialog.
     */
    const STYLE = `
.dsh-purge-session__root {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
  pointer-events: auto;
  -webkit-app-region: no-drag;
}
.dsh-purge-session__mask {
  position: absolute;
  inset: var(--dsh-frame-chrome-top, 0px) 0 0;
  backdrop-filter: var(--dsw-mask-blur, blur(2px));
}
.dsh-purge-session__mask::after {
  content: '';
  position: absolute;
  inset: 0;
  background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.24));
  animation: dsh-purge-session-enter var(--ds-transition-duration, 150ms) var(--ds-ease-in-out, ease-in-out);
}
.dsh-purge-session__dialog {
  box-sizing: border-box;
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 20px;
  width: min(440px, 100%);
  max-height: 100%;
  overflow: hidden;
  padding: 0 0 24px;
  border: 0;
  border-radius: var(--dsw-radius-panel, 16px);
  background: var(--dsw-alias-bg-layer-2, #fff);
  color: var(--dsw-alias-label-primary, #111);
  box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.18));
  animation: dsh-purge-session-enter var(--ds-transition-duration, 150ms) var(--ds-ease-in-out, ease-in-out);
}
@supports (height: 100dvh) {
  .dsh-purge-session__dialog {
    max-height: calc(100dvh - 48px);
  }
}
.dsh-purge-session__dialog:focus {
  outline: none;
}
.dsh-purge-session__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 22px 14px 12px 24px;
}
.dsh-purge-session__title {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #111);
}
.dsh-purge-session__close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, #555);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}
/* The close button and the footer buttons are the same control at two sizes, so
   their interaction states are declared once for both. The destructive hover
   below overrides the shared one, exactly as it did when they were separate. */
.dsh-purge-session__close:hover:not(:disabled),
.dsh-purge-session__button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.06));
}
.dsh-purge-session__close:disabled,
.dsh-purge-session__button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.dsh-purge-session__close:focus-visible,
.dsh-purge-session__button:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4a65e8));
  outline-offset: 2px;
}
/* The description, the id line that stands in for a missing title, and the
   descendant line form one stack, so the 8px between them does not become a
   second 20px gap in the dialog's own column. */
.dsh-purge-session__intro {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.dsh-purge-session__description {
  margin: 0;
  padding: 0 24px;
  font-size: 14px;
  line-height: 22px;
  font-weight: 400;
  color: var(--dsw-alias-label-secondary, #555);
}
/* An untitled session has no name to quote, so the id says which session is
   about to go. It is secondary, one step quieter than the description, and it
   never wraps: a UUID would push the dialog wider than 440px. */
.dsh-purge-session__meta {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  margin: 0;
  padding: 0 24px;
  font-size: 12px;
  line-height: 18px;
}
.dsh-purge-session__meta-label {
  flex: none;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #777));
}
.dsh-purge-session__meta-value {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #555);
}
.dsh-purge-session__body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 0 24px;
}
.dsh-purge-session__error {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary, #d92d20);
  overflow-wrap: anywhere;
}
.dsh-purge-session__pending {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, #555);
}
.dsh-purge-session__footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 0 24px;
}
.dsh-purge-session__button {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 36px;
  min-width: 72px;
  padding: 0 14px;
  border: none;
  border-radius: var(--dsw-radius-md, 12px);
  background: transparent;
  color: var(--dsw-alias-label-primary, #111);
  font-size: 14px;
  line-height: 22px;
  cursor: pointer;
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12)));
}
.dsh-purge-session__button--danger:not(:disabled) {
  color: var(--dsw-alias-state-error-primary, #d92d20);
}
.dsh-purge-session__button--danger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(217, 45, 32, 0.1));
}
@keyframes dsh-purge-session-enter {
  0% {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-purge-session__mask::after,
  .dsh-purge-session__dialog {
    animation: none;
  }
}
`

    /** The browser-side slice of the Cordis context this half uses. */
    interface ClientSlotProps {
      useStore<T>(select: (state: PurgeRequestState) => T): T
      t: Translate
      notify: Notify
    }

    interface ClientContext {
      locale: {
        register(namespace: string, dictionaries: Record<string, Dictionary>): () => void
        bind(namespace: string): Translate
      }
      effect(callback: () => unknown, label?: string): () => void
      contextMenus: {
        register(contribution: {
          id: string
          target: string
          order: number
          resolve(target: SessionTarget): Array<{
            id: string
            label: string
            icon: { key: string }
            danger: boolean
            separatorBefore: boolean
            run(): void
          }>
        }): () => void
        notify: Notify
      }
      slots: {
        inject(name: string, callback: () => unknown): void
        register(
          contribution: {
            name: string
            id: string
            locale: string
            store: unknown
            inject(): { notify: Notify }
          },
          render: (props: ClientSlotProps) => unknown,
        ): unknown
      }
    }

    return {
      inject: ['slots', 'locale', 'contextMenus'],
      apply(ctx: ClientContext) {
        // The pending confirmation, shared by the menu action that raises it
        // and the overlay surface that renders it. The plugin owns one
        // instance, and the slot registration is pointed at that same instance
        // by overriding the handle's `create`: otherwise the overlay would
        // mount a second, permanently empty store and no dialog would appear.
        const request = createPurgeRequestStore()
        const instance = request.create()
        const shared = { ...request, create: () => instance }
        const t = ctx.locale.bind(NS)

        // One style element, owned by this plugin and removed when it unloads.
        const style = document.createElement('style')
        style.setAttribute('data-plugin', '@dinhdev666/dsh-purge-session')
        style.textContent = STYLE
        ctx.effect(() => {
          document.head.append(style)
          return () => { style.remove() }
        }, 'dsh-purge-session: styles')

        // The dictionaries for this plugin's namespace. The locale service falls
        // back to English for a key another locale does not translate.
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'dsh-purge-session: dictionaries')

        // The Session menu action. It goes through the shared context-menu
        // service, so the host renders it with its own item styling — the same
        // font size, spacing, icon slot and danger colour as the built-in
        // Session actions.
        ctx.effect(() => ctx.contextMenus.register({
          id: 'session.delete',
          target: 'session',
          order: 550,
          resolve: ({ sessionId, displayTitle }) => [{
            id: 'delete',
            label: t('menu.deleteSession'),
            icon: { key: ICON_KEY },
            danger: true,
            separatorBefore: true,
            run: () => { instance.actions.request({ sessionId, displayTitle }) },
          }],
        }), 'dsh-purge-session: delete session menu action')

        // The confirmation dialog, in the frame-wide overlay layer so it
        // outlives the row menu that raised it.
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-purge-session.confirm',
          locale: NS,
          store: shared,
          inject: () => ({
            notify: (text: string, success: boolean) => { ctx.contextMenus.notify(text, success) },
          }),
        }, (props) => {
          const pending = props.useStore((state) => state)
          if (pending === null || pending === undefined || pending.sessionId === undefined) return null
          // The row's title goes through as it arrived. Substituting the session
          // id here is what put a UUID (or, for an empty title, nothing at all)
          // inside the description's quotes; the dialog decides what to say
          // about a session that has no name yet.
          return h(ConfirmDialog, {
            request: { sessionId: pending.sessionId, displayTitle: pending.displayTitle },
            t: props.t,
            notify: props.notify,
            onSettle: () => { instance.actions.settle() },
          })
        }))
      },
    }
  },
})
