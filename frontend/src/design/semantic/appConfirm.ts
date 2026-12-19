/**
 * confirmDestructive - asks the user to confirm a destructive step with
 * Framework7's native-styled dialog (iOS or Material, from the app theme).
 *
 * Resolves true only when the user presses the confirm button; Cancel, a tap
 * outside or closing the dialog resolves false. Framework7 inserts dialog text
 * as HTML, so every string is escaped.
 */
import { f7 } from 'framework7-vue'

export interface ConfirmDestructiveOptions {
  title: string
  text: string
  confirmText: string
  cancelText: string
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export function escapeDialogText(value: string): string {
  return value.replace(/[&<>"']/g, ch => HTML_ESCAPES[ch])
}

export function confirmDestructive(options: ConfirmDestructiveOptions): Promise<boolean> {
  return new Promise(resolve => {
    let confirmed = false
    const dialog = f7.dialog.create({
      title: escapeDialogText(options.title),
      text: escapeDialogText(options.text),
      cssClass: 'app-destructive-confirm',
      buttons: [
        { text: escapeDialogText(options.cancelText) },
        { text: escapeDialogText(options.confirmText), color: 'red', strong: true, onClick: () => { confirmed = true } },
      ],
      on: {
        closed: () => {
          dialog.destroy()
          resolve(confirmed)
        },
      },
    })
    dialog.open()
  })
}
