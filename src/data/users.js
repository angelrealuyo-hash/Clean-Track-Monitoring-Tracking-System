// Profiles of the demo accounts (names and sign-in identifiers only).
// NO PASSWORDS here: this file is part of the website's code. Demo passwords
// exist only on the server (server/demoAccounts.js) for new development
// databases, and demo sign-in works only in development when the server
// allows it (CLEANTRACK_DEMO_LOGIN=true; see server/security.js).
export const demoUsers = {
  admin: {
    email: 'admin@cleantrack.gov',
    name: 'Officer Marcus Vance',
    title: 'Barangay Solid Waste Lead',
    initials: 'MV',
  },
  resident: {
    id: 'RES-402',
    email: 'maria.santos@email.com',
    name: 'Maria Clara Santos',
    initials: 'MS',
    phone: '+63 917 555 0192',
    address: 'Demo address, Purok 2',
    purok: 'Purok 2',
    householdId: 'HH-HAGONOY-402',
  },
  driver: {
    id: 'DRV-01',
    email: 'driver.ortiz@cleantrack.ph',
  },
}
