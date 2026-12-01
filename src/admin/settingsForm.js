// The optional text settings on the Admin Settings page (Barangay Name, Office
// Phone). A setting may be missing or null, e.g. in a database where it was
// never stored: the form then shows an empty field, saving never fails, and
// nothing is invented. Pure functions (unit-tested in tests/settingsform.test.js).

/** The text to show for a setting: '' when it is missing, null or not text. */
export const textSetting = (value) => (typeof value === 'string' ? value : '')

export const OFFICE_PHONE_PATTERN = /^\+?[\d\s()-]{7,20}$/

/**
 * Checks the text settings in `draft` and returns { patch, errors }.
 * - patch: the trimmed values to save. A setting that is not stored yet
 *   (missing or null in `saved`) and left empty stays unset: no empty value is
 *   written for it. A stored setting that is cleared is saved as ''.
 * - errors: field messages (same rules as before); empty when all is well.
 */
export function checkTextSettings(draft, saved = {}) {
  const values = {
    barangayName: textSetting(draft?.barangayName).trim(),
    officePhone: textSetting(draft?.officePhone).trim(),
  }
  const errors = {}
  if (values.barangayName && values.barangayName.length < 3) errors.barangayName = 'Use at least 3 characters, or leave it empty.'
  if (values.officePhone && !OFFICE_PHONE_PATTERN.test(values.officePhone)) errors.officePhone = 'Use digits, spaces, ( ) - and + only, e.g. (02) 8123 4567.'
  const patch = {}
  for (const [key, value] of Object.entries(values)) if (value || typeof saved?.[key] === 'string') patch[key] = value
  return { patch, errors }
}
