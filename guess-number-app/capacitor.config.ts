import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'org.flamebots.guessnumber',
  appName: 'guessnumber',
  webDir: 'dist/guess-number-app/browser',
  server: {
    url: 'https://guessnumber.sparkservos.org',
    cleartext: false
  },
  plugins: {
    GoogleAuth: {
      scopes: ['profile', 'email'],
      serverClientId: '684202897324-db9gb6rpbhabmegjf9l96l70rq5cf7h5.apps.googleusercontent.com',
      forceCodeForRefreshToken: false
    }
  }
};

export default config;
