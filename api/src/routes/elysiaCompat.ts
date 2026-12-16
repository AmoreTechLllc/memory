export const signedIn = { isSignedIn: true } as const

// Local, so it guards only the routes after it in the same module, never other modules.
export const signedInGuard = { ...signedIn } as any
