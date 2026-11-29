// The single barangay this system serves. No barangay name is shown in the
// apps; an admin can add one in Settings (General → Barangay Name).
// Everything marked DEMO below is placeholder data: replace it with information
// confirmed by barangay personnel before real use.
export const barangay = {
  name: '',
  city: '',
  lgu: 'Barangay Solid Waste Office',
  // DEMO placeholders, not real phone numbers. Replace with the official hotlines.
  hotline: '(02) 0000-0000 (demo)',
  tanodHotline: '(02) 0000-0001 (demo)',
  hotlineIsDemo: true,
  // No built-in map centre: the admin sets the verified one in Settings → General → Map Centre
  // (see src/data/mapCenter.js). Until then maps fit the route's own points.
  center: null,
  // DEMO purok list; confirm the actual puroks with the barangay.
  puroks: ['Purok 1', 'Purok 2', 'Purok 3', 'Purok 4', 'Purok 5', 'Purok 6'],
}
