export const supportedLocales = ['en', 'es'] as const

export type ApiLocale = (typeof supportedLocales)[number]
export type HeaderBag = Record<string, string | string[] | undefined>

const defaultLocale: ApiLocale = 'en'

const messages: Record<ApiLocale, Record<string, string>> = {
  en: {
    'common.mustBeSignedIn': 'You must be signed in to do that',
    'common.forbidden': 'Your account does not have access to that',
    'media.upload.multipartRequired': 'Media uploads must use multipart form data',
    'media.upload.invalidBody': 'Could not read the uploaded media',
    'media.upload.fileRequired': 'Choose an image or video file to upload',
    'media.upload.tooLarge': 'That media file is too large',
    'media.upload.unsupportedType': 'That media type is not supported',
    'media.upload.failed': 'Could not upload media to your pod',
    'media.attachments.tooMany': 'You can attach up to 8 media files',
    'media.attachments.invalid': 'One of those media attachments is invalid',
    'media.attachments.notFound': 'Media attachment not found',
    'media.attachments.notAttachable': 'That media attachment is not ready to post',
    'common.userNotFound': 'User not found',
    'auth.alreadyLoggedIn': "You're already logged in",
    'auth.endpointBadStatus': "Endpoint didn't respond with a 200 status code",
    'auth.endpointNoToken': 'Endpoint did not return a token',
    'auth.userCheckFailed': 'Error while checking user',
    'auth.loggedOut': 'You have been logged out',
    'auth.providerNoToken': 'Provider did not return a token',
    'auth.providerError': 'Error with the provider',
    'auth.invalidCredentials': 'Wrong username or password',
    'auth.providerUnavailable': 'The pod provider could not be reached. Try again in a moment',
    'auth.usernameTaken': 'That username is already taken',
    'auth.emailTaken': 'An account with that email already exists',
    'auth.usernameInvalid': 'Usernames can only use lowercase letters, numbers, - and _',
    'auth.usernameTooShort': 'That username is too short',
    'auth.usernameReserved': 'That username is reserved',
    'auth.emailInvalid': 'That email address is not valid',
    'auth.passwordTooShort': 'Passwords must be at least 8 characters',
    'auth.invalidJson': 'The request body is not valid JSON',
    'oidc.missingPrepareParams': 'Missing OIDC prepare parameters',
    'oidc.unableToPrepare': 'Unable to prepare OIDC login',
    'oidc.unsupportedProvider': 'That pod provider is not supported here',
    'oidc.missingCallbackParams': 'Missing OIDC callback parameters',
    'oidc.unusableAccessToken': 'OIDC provider did not return a usable access token',
    'oidc.unableToComplete': 'Unable to complete OIDC login',
    'profile.fetchFailed': 'Pod server profile request failed',
    'profile.actorMustBeObject': 'actor must be an object',
    'profile.currentFetchFailed': 'Unable to load the current profile before updating it',
    'profile.updateFailed': 'Pod server profile update failed',
    'profile.statusMustBeObject': 'status must be an object',
    'profile.statusContentRequired': 'status content is required',
    'profile.statusContentTooLong': 'status content must be 100 characters or fewer',
    'profile.statusEndTimeInvalid': 'status endTime must be a valid date-time',
    'profile.statusEndTimePast': 'status endTime must be in the future',
    'profile.statusAttachmentInvalid': 'status attachment must be a supported link object',
    'profile.statusAttachmentUrlInvalid': 'status attachment link must be an absolute http(s) URL',
    'profile.attributionDomainsInvalid': 'author attribution domains must be valid domains or http(s) URLs',
    'profile.attributionDomainsTooMany': 'author attribution supports at most 10 domains',
    'profile.discoveryIndexableInvalid': 'indexable must be a boolean value',
    'profile.discoveryNoindexInvalid': 'noindex must be a boolean value',
    'profile.discoveryDiscoverableInvalid': 'discoverable must be a boolean value',
    'profile.discoveryFlagsConflict': 'indexable and noindex values conflict',
    'accounts.collectionsUnavailable': 'That account\'s feeds, starter packs and lists could not be read right now',
    'accounts.followSelf': 'You cannot follow your own account',
    'accounts.followBlocked': 'You cannot follow this account',
    'accounts.noBlueskyIdentity': 'That account is only on Bluesky, and your account has no Bluesky identity to follow it from',
    'accounts.notFound': 'That account could not be found',
    'explore.queryTooShort': 'Type at least two characters to search',
    'explore.rateLimited': 'Too many searches in a short time. Try again in a minute',
    'explore.unavailable': 'This could not be loaded right now. Try again in a moment',
    'follow.failed': 'Pod server follow request failed',
    'follow.objectUriHttps': 'objectUri must be an absolute https:// URL',
    'follow.resolveFailed': 'Pod server follow target resolution request failed',
    'reply.objectUriHttps': 'objectUri must be an absolute https:// URL',
    'reply.contentEmpty': 'Reply content must not be empty',
    'reply.resolveFailed': 'Pod server reply policy request failed',
    'reply.submitFailed': 'Pod server reply request failed',
    'reply.targetRequired': 'Send exactly one of objectUri (https://) or atUri (at://)',
    'reply.atIdentityMissing': 'Your account has no Bluesky identity, so it cannot reply to Bluesky posts',
    'reply.atParentUnknown': 'This Bluesky post (or its thread root) is not known here yet, so a reply cannot reference it',
    'reply.atTooLong': 'Bluesky replies are limited to 300 characters',
    'reply.atSubmitFailed': 'Publishing the reply to Bluesky failed',
    'metadata.actorUriHttps': 'actorUri must be an absolute https:// URL',
    'metadata.hrefHttps': 'href must be an absolute https:// URL',
    'metadata.verifyActorFailed': 'Pod server actor metadata verification request failed',
    'metadata.verifyRelMeFailed': 'Pod server rel=me verification request failed',
    'notifications.fetchStatusFailed': 'Unable to fetch ActivityPods app status',
    'notifications.upgradeRequired': 'Pod requires application authorization upgrade before webhook activation',
    'notifications.bootstrapFailed': 'Unable to bootstrap ActivityPods notifications',
    'notifications.listFailed': 'Unable to list notifications',
    'notifications.podUnavailable': 'Your Pod provider does not keep a notification list yet',
    'notifications.tryAgain': 'Your notifications cannot be read right now. Try again in a moment',
    'notifications.invalidMarker': 'That is not a notification',
    'notifications.pushUnavailable': 'Your Pod provider cannot send push notifications yet',
    'notifications.alertsUnavailable': 'Your Pod provider does not offer alerts for accounts yet',
    'notifications.alertsNotAllowed': 'Follow this account first, or this account does not allow alerts',
    'notifications.invalidSubscription': 'This browser gave a push subscription that cannot be used',
    'notifications.streamLogin': 'Sign in to your Pod again to get live updates',
    'notifications.streamUnavailable': 'Live updates are not available right now',
    'activitypods.webhooks.invalidUserId': 'Invalid user id',
    'activitypods.webhooks.unknownTargetUser': 'Unknown webhook target user',
    'activitypods.webhooks.unauthorized': 'Unauthorized',
    'activitypods.webhooks.payloadTooLarge': 'Payload too large',
    'activitypods.webhooks.invalidPayload': 'Invalid notification payload',
    'posts.createFailed': 'Error while creating the post',
    'posts.contentOrAttachmentRequired': 'Add text or media before posting',
    'posts.editNotFound': 'That post was not found',
    'posts.editForbidden': 'You can only edit your own posts',
    'posts.editUnsupported': 'This post can\'t be edited',
    'posts.editEmpty': 'Add text before saving the edit',
    'posts.editFailed': 'Error while editing the post',
    'posts.idempotencyKeyInvalid': 'That idempotency key is not valid',
    'posts.idempotencyKeyConflict': 'That idempotency key was already used for a different post',
    'conversations.noMessagesYet': 'No messages yet',
    'conversations.unknown': 'Unknown',
    'conversations.fetchListFailed': 'Failed to fetch conversations',
    'conversations.notFound': 'Conversation not found',
    'conversations.fetchFailed': 'Failed to fetch conversation',
    'conversations.createFailed': 'Failed to create conversation',
    'conversations.notMember': 'Not a member of this conversation',
    'conversations.sendFailed': 'Failed to send message',
    'wall.postEmpty': 'Write something before posting on this wall',
    'wall.postTooLong': 'Wall posts may be at most 500 characters',
    'wall.targetNotFound': 'That profile was not found',
    'wall.postNotFound': 'That wall post was not found',
    'wall.forbidden': 'You do not have permission to do that',
    'wall.invalidPostId': 'Invalid post ID',
    'wall.postFailed': 'Could not publish the wall post to your pod',
    'profile.imageKindUnknown': 'Only the profile photo (icon) and header (image) can be set here',
    'profile.imageRequired': 'Choose an image to upload',
    'profile.imageTooLarge': 'That image is too large',
    'profile.imageUnsupported': 'Use an AVIF, GIF, JPEG, PNG or WebP image',
    'onboarding.invalidChoices': 'Some onboarding choices are not valid',
    'onboarding.codeInvalid': 'Enter the 6-digit code from the email',
    'onboarding.codeWrong': 'That code is not right',
    'onboarding.codeExpired': 'This code has expired. Ask for a new one',
    'onboarding.tooManyCodes': 'Too many codes were sent to this account. Try again in an hour',
    'onboarding.mailPaused': 'Verification email is paused for today. Try again tomorrow',
    'onboarding.undeliverable': 'This email address cannot receive mail',
    'onboarding.noEmail': 'This account has no email address to verify',
    'onboarding.podSessionExpired': 'Your Pod session has ended. Sign in again',
    'onboarding.moderationAccessRequired': 'Memory needs the moderation permission on your Pod (Settings, App permissions) to save these settings',
    'onboarding.providerUnavailable': 'Your Pod provider did not answer. Try again in a few minutes',
    'onboarding.suggestionsUnavailable': 'Suggestions are not available right now. Try again in a moment.',
    'starterPacks.notFound': 'This starter pack is not available',
    'starterPacks.invalid': 'Some of these starter pack details are not valid',
    'starterPacks.busy': 'This starter pack is being changed. Try again in a moment',
    'starterPacks.rateLimited': 'Too many starter pack changes for now. Try again later',
    'starterPacks.tryAgain': 'This starter pack cannot be loaded right now. Try again in a moment',
    'savedFeeds.invalid': 'That is not a feed that can be pinned',
    'savedFeeds.noAtprotoAccount': 'Pinned feeds need the Bluesky side of your account, which is not set up yet',
    'savedFeeds.tryAgain': 'Your pinned feeds cannot be changed right now. Try again in a moment',
    'savedFeeds.accessRequired': 'Memory needs the Pin feeds permission on your Pod (Settings, App permissions) for this',
    'chat.invalid': 'That can’t be sent as an encrypted chat',
    'chat.accessRequired': 'Memory needs the Chat permission on your Pod (Settings, App permissions) for this',
    'chat.notFound': 'That chat item isn’t there',
    'chat.versionConflict': 'This changed on another of your devices. Load it again and retry',
    'chat.vaultFull': 'Your chat history storage is full',
    'chat.tryAgain': 'Chat is not available right now. Try again in a moment',
    'chat.blueskyRefused': 'Bluesky chat didn’t accept that',
    'chat.noBlueskyAccount': 'Your account has no Bluesky identity here, so Bluesky chat isn’t available',
  },
  es: {
    'common.mustBeSignedIn': 'Debes iniciar sesión para hacer eso',
    'common.forbidden': 'Tu cuenta no tiene acceso a eso',
    'media.upload.multipartRequired': 'Las subidas de medios deben usar datos de formulario multipart',
    'media.upload.invalidBody': 'No se pudo leer el archivo multimedia subido',
    'media.upload.fileRequired': 'Elige una imagen o video para subir',
    'media.upload.tooLarge': 'Ese archivo multimedia es demasiado grande',
    'media.upload.unsupportedType': 'Ese tipo de medio no es compatible',
    'media.upload.failed': 'No se pudo subir el contenido multimedia a tu pod',
    'media.attachments.tooMany': 'Puedes adjuntar hasta 8 archivos multimedia',
    'media.attachments.invalid': 'Uno de esos adjuntos multimedia no es válido',
    'media.attachments.notFound': 'No se encontró el adjunto multimedia',
    'media.attachments.notAttachable': 'Ese adjunto multimedia no está listo para publicarse',
    'common.userNotFound': 'Usuario no encontrado',
    'auth.alreadyLoggedIn': 'Ya has iniciado sesión',
    'auth.endpointBadStatus': 'El endpoint no respondió con un código 200',
    'auth.endpointNoToken': 'El endpoint no devolvió un token',
    'auth.userCheckFailed': 'Se produjo un error al comprobar el usuario',
    'auth.loggedOut': 'Se cerró tu sesión',
    'auth.providerNoToken': 'El proveedor no devolvió un token',
    'auth.providerError': 'Se produjo un error con el proveedor',
    'auth.invalidCredentials': 'Usuario o contraseña incorrectos',
    'auth.providerUnavailable': 'No se pudo contactar con el proveedor del pod. Inténtalo de nuevo en un momento',
    'auth.usernameTaken': 'Ese nombre de usuario ya está en uso',
    'auth.emailTaken': 'Ya existe una cuenta con ese correo',
    'auth.usernameInvalid': 'Los nombres de usuario solo pueden usar minúsculas, números, - y _',
    'auth.usernameTooShort': 'Ese nombre de usuario es demasiado corto',
    'auth.usernameReserved': 'Ese nombre de usuario está reservado',
    'auth.emailInvalid': 'Esa dirección de correo no es válida',
    'auth.passwordTooShort': 'La contraseña debe tener al menos 8 caracteres',
    'auth.invalidJson': 'El cuerpo de la petición no es JSON válido',
    'oidc.missingPrepareParams': 'Faltan parámetros para preparar OIDC',
    'oidc.unableToPrepare': 'No se pudo preparar el inicio de sesión OIDC',
    'oidc.unsupportedProvider': 'Ese proveedor de pods no es compatible aquí',
    'oidc.missingCallbackParams': 'Faltan parámetros del callback OIDC',
    'oidc.unusableAccessToken': 'El proveedor OIDC no devolvió un token de acceso utilizable',
    'oidc.unableToComplete': 'No se pudo completar el inicio de sesión OIDC',
    'profile.fetchFailed': 'Falló la solicitud del perfil al servidor del pod',
    'profile.actorMustBeObject': 'actor debe ser un objeto',
    'profile.currentFetchFailed': 'No se pudo cargar el perfil actual antes de actualizarlo',
    'profile.updateFailed': 'Falló la actualización del perfil en el servidor del pod',
    'profile.statusMustBeObject': 'status debe ser un objeto',
    'profile.statusContentRequired': 'el contenido del estado es obligatorio',
    'profile.statusContentTooLong': 'el contenido del estado debe tener 100 caracteres o menos',
    'profile.statusEndTimeInvalid': 'status endTime debe ser una fecha y hora válidas',
    'profile.statusEndTimePast': 'status endTime debe estar en el futuro',
    'profile.statusAttachmentInvalid': 'el adjunto del estado debe ser un enlace compatible',
    'profile.statusAttachmentUrlInvalid': 'el enlace adjunto del estado debe ser una URL http(s) absoluta',
    'profile.attributionDomainsInvalid': 'los dominios de atribución del autor deben ser dominios válidos o URL http(s)',
    'profile.attributionDomainsTooMany': 'la atribución de autor admite como máximo 10 dominios',
    'profile.discoveryIndexableInvalid': 'indexable debe ser un valor booleano',
    'profile.discoveryNoindexInvalid': 'noindex debe ser un valor booleano',
    'profile.discoveryDiscoverableInvalid': 'discoverable debe ser un valor booleano',
    'profile.discoveryFlagsConflict': 'los valores de indexable y noindex entran en conflicto',
    'accounts.collectionsUnavailable': 'No se pudieron leer ahora los feeds, paquetes de inicio y listas de esa cuenta',
    'accounts.followSelf': 'No puedes seguir tu propia cuenta',
    'accounts.followBlocked': 'No puedes seguir esta cuenta',
    'accounts.noBlueskyIdentity': 'Esa cuenta solo está en Bluesky y la tuya no tiene una identidad de Bluesky para seguirla',
    'accounts.notFound': 'No se encontró esa cuenta',
    'explore.queryTooShort': 'Escribe al menos dos caracteres para buscar',
    'explore.rateLimited': 'Demasiadas búsquedas en poco tiempo. Inténtalo en un minuto',
    'explore.unavailable': 'No se pudo cargar ahora. Inténtalo de nuevo en un momento',
    'follow.failed': 'Falló la solicitud de seguimiento al servidor del pod',
    'follow.objectUriHttps': 'objectUri debe ser una URL absoluta https://',
    'follow.resolveFailed': 'Falló la solicitud de resolución del objetivo de seguimiento al servidor del pod',
    'reply.objectUriHttps': 'objectUri debe ser una URL absoluta https://',
    'reply.contentEmpty': 'El contenido de la respuesta no puede estar vacío',
    'reply.resolveFailed': 'Falló la solicitud de política de respuesta al servidor del pod',
    'reply.submitFailed': 'Falló el envío de la respuesta al servidor del pod',
    'reply.targetRequired': 'Envía exactamente uno de objectUri (https://) o atUri (at://)',
    'reply.atIdentityMissing': 'Tu cuenta no tiene identidad de Bluesky, así que no puede responder a publicaciones de Bluesky',
    'reply.atParentUnknown': 'Esta publicación de Bluesky (o la raíz de su hilo) aún no se conoce aquí, así que no se puede responder',
    'reply.atTooLong': 'Las respuestas en Bluesky están limitadas a 300 caracteres',
    'reply.atSubmitFailed': 'Falló la publicación de la respuesta en Bluesky',
    'metadata.actorUriHttps': 'actorUri debe ser una URL absoluta https://',
    'metadata.hrefHttps': 'href debe ser una URL absoluta https://',
    'metadata.verifyActorFailed': 'Falló la solicitud de verificación de metadatos del actor al servidor del pod',
    'metadata.verifyRelMeFailed': 'Falló la solicitud de verificación rel=me al servidor del pod',
    'notifications.fetchStatusFailed': 'No se pudo obtener el estado de la app ActivityPods',
    'notifications.upgradeRequired': 'El pod requiere una actualización de autorización antes de activar el webhook',
    'notifications.bootstrapFailed': 'No se pudieron preparar las notificaciones de ActivityPods',
    'notifications.listFailed': 'No se pudieron listar las notificaciones',
    'notifications.podUnavailable': 'Tu proveedor de Pod todavía no guarda una lista de notificaciones',
    'notifications.tryAgain': 'Tus notificaciones no se pueden leer ahora. Inténtalo en un momento',
    'notifications.invalidMarker': 'Eso no es una notificación',
    'notifications.pushUnavailable': 'Tu proveedor de Pod todavía no puede enviar notificaciones push',
    'notifications.alertsUnavailable': 'Tu proveedor de Pod todavía no ofrece alertas de cuentas',
    'notifications.alertsNotAllowed': 'Sigue primero a esta cuenta, o esta cuenta no permite alertas',
    'notifications.invalidSubscription': 'Este navegador dio una suscripción push que no se puede usar',
    'notifications.streamLogin': 'Vuelve a iniciar sesión en tu Pod para recibir novedades al instante',
    'notifications.streamUnavailable': 'Las novedades al instante no están disponibles ahora',
    'activitypods.webhooks.invalidUserId': 'Id de usuario no válido',
    'activitypods.webhooks.unknownTargetUser': 'Usuario de destino del webhook desconocido',
    'activitypods.webhooks.unauthorized': 'No autorizado',
    'activitypods.webhooks.payloadTooLarge': 'La carga útil es demasiado grande',
    'activitypods.webhooks.invalidPayload': 'La carga útil de la notificación no es válida',
    'posts.createFailed': 'Se produjo un error al crear la publicación',
    'posts.contentOrAttachmentRequired': 'Agrega texto o contenido multimedia antes de publicar',
    'posts.editNotFound': 'No se encontró esa publicación',
    'posts.editForbidden': 'Solo puedes editar tus propias publicaciones',
    'posts.editUnsupported': 'Esta publicación no se puede editar',
    'posts.editEmpty': 'Agrega texto antes de guardar la edición',
    'posts.editFailed': 'Se produjo un error al editar la publicación',
    'posts.idempotencyKeyInvalid': 'Esa clave de idempotencia no es válida',
    'posts.idempotencyKeyConflict': 'Esa clave de idempotencia ya se usó para otra publicación',
    'conversations.noMessagesYet': 'Todavía no hay mensajes',
    'conversations.unknown': 'Desconocido',
    'conversations.fetchListFailed': 'No se pudieron obtener las conversaciones',
    'conversations.notFound': 'No se encontró la conversación',
    'conversations.fetchFailed': 'No se pudo obtener la conversación',
    'conversations.createFailed': 'No se pudo crear la conversación',
    'conversations.notMember': 'No eres miembro de esta conversación',
    'conversations.sendFailed': 'No se pudo enviar el mensaje',
    'wall.postEmpty': 'Escribe algo antes de publicar en este muro',
    'wall.postTooLong': 'Las publicaciones del muro pueden tener como máximo 500 caracteres',
    'wall.targetNotFound': 'No se encontró ese perfil',
    'wall.postNotFound': 'No se encontró esa publicación del muro',
    'wall.forbidden': 'No tienes permiso para hacer eso',
    'wall.invalidPostId': 'ID de publicación no válido',
    'wall.postFailed': 'No se pudo publicar en el muro de tu pod',
    'profile.imageKindUnknown': 'Aquí solo se pueden cambiar la foto de perfil (icon) y la cabecera (image)',
    'profile.imageRequired': 'Elige una imagen para subir',
    'profile.imageTooLarge': 'Esa imagen es demasiado grande',
    'profile.imageUnsupported': 'Usa una imagen AVIF, GIF, JPEG, PNG o WebP',
    'onboarding.invalidChoices': 'Algunas opciones de bienvenida no son válidas',
    'onboarding.codeInvalid': 'Escribe el código de 6 dígitos del correo',
    'onboarding.codeWrong': 'Ese código no es correcto',
    'onboarding.codeExpired': 'Este código ha caducado. Pide uno nuevo',
    'onboarding.tooManyCodes': 'Se enviaron demasiados códigos a esta cuenta. Inténtalo dentro de una hora',
    'onboarding.mailPaused': 'El correo de verificación está en pausa hoy. Inténtalo mañana',
    'onboarding.undeliverable': 'Esta dirección no puede recibir correo',
    'onboarding.noEmail': 'Esta cuenta no tiene una dirección de correo que verificar',
    'onboarding.podSessionExpired': 'Tu sesión del Pod terminó. Vuelve a iniciar sesión',
    'onboarding.moderationAccessRequired': 'Memory necesita el permiso de moderación en tu Pod (Ajustes, Permisos de apps) para guardar estos ajustes',
    'onboarding.providerUnavailable': 'Tu proveedor de Pod no respondió. Inténtalo en unos minutos',
    'onboarding.suggestionsUnavailable': 'Las sugerencias no están disponibles ahora. Inténtalo de nuevo en un momento.',
    'starterPacks.notFound': 'Este paquete de inicio no está disponible',
    'starterPacks.invalid': 'Algunos datos de este paquete de inicio no son válidos',
    'starterPacks.busy': 'Este paquete de inicio se está cambiando. Inténtalo en un momento',
    'starterPacks.rateLimited': 'Demasiados cambios en paquetes de inicio por ahora. Inténtalo más tarde',
    'starterPacks.tryAgain': 'Este paquete de inicio no se puede cargar ahora. Inténtalo en un momento',
    'savedFeeds.invalid': 'Ese no es un feed que se pueda fijar',
    'savedFeeds.noAtprotoAccount': 'Los feeds fijados necesitan la parte de Bluesky de tu cuenta, que aún no está lista',
    'savedFeeds.tryAgain': 'Tus feeds fijados no se pueden cambiar ahora. Inténtalo en un momento',
    'savedFeeds.accessRequired': 'Memory necesita el permiso Fijar feeds en tu Pod (Ajustes, Permisos de apps) para esto',
    'chat.invalid': 'Eso no se puede enviar como chat cifrado',
    'chat.accessRequired': 'Memory necesita el permiso Chat en tu Pod (Ajustes, Permisos de apps) para esto',
    'chat.notFound': 'Ese elemento del chat no está',
    'chat.versionConflict': 'Esto cambió en otro de tus dispositivos. Vuelve a cargarlo e inténtalo de nuevo',
    'chat.vaultFull': 'El almacenamiento de tu historial de chat está lleno',
    'chat.tryAgain': 'El chat no está disponible ahora. Inténtalo en un momento',
    'chat.blueskyRefused': 'El chat de Bluesky no lo aceptó',
    'chat.noBlueskyAccount': 'Tu cuenta no tiene identidad de Bluesky aquí, así que el chat de Bluesky no está disponible',
  },
}

export function resolveLocale(headerValue: string | null | undefined): ApiLocale {
  if (!headerValue) return defaultLocale

  const candidates = headerValue
    .split(',')
    .map(part => part.trim().split(';')[0]?.toLowerCase())
    .filter(Boolean)

  for (const candidate of candidates) {
    const direct = supportedLocales.find(locale => locale === candidate)
    if (direct) return direct

    const prefix = supportedLocales.find(locale => candidate?.startsWith(`${locale}-`))
    if (prefix) return prefix
  }

  return defaultLocale
}

export function translate(locale: ApiLocale, key: string, params?: Record<string, string | number>): string {
  const template = messages[locale][key] ?? messages[defaultLocale][key] ?? key
  return template.replace(/\{(\w+)\}/g, (_, token: string) => String(params?.[token] ?? `{${token}}`))
}

export function appendVaryHeader(current: string | undefined, value: string): string {
  const items = new Set(
    String(current || '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean),
  )
  items.add(value)
  return Array.from(items).join(', ')
}

export function localeFromHeaders(headers: HeaderBag): ApiLocale {
  const acceptLanguage = headers['accept-language']
  const normalized = Array.isArray(acceptLanguage) ? acceptLanguage.join(',') : acceptLanguage
  return resolveLocale(normalized)
}

export function applyLocaleHeaders(set: { headers: Record<string, string | number | undefined> }, locale: ApiLocale): void {
  set.headers['content-language'] = locale
  set.headers.vary = appendVaryHeader(typeof set.headers.vary === 'string' ? set.headers.vary : undefined, 'Accept-Language')
}

export function localizedMessage(headers: HeaderBag, key: string, params?: Record<string, string | number>): string {
  return translate(localeFromHeaders(headers), key, params)
}

export function formatRelativeTime(date: Date, locale: ApiLocale): string {
  const diffMs = date.getTime() - Date.now()
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  const week = 7 * day
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })

  if (Math.abs(diffMs) < minute) return rtf.format(0, 'second')
  if (Math.abs(diffMs) < hour) return rtf.format(Math.round(diffMs / minute), 'minute')
  if (Math.abs(diffMs) < day) return rtf.format(Math.round(diffMs / hour), 'hour')
  if (Math.abs(diffMs) < week) return rtf.format(Math.round(diffMs / day), 'day')

  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date)
}
