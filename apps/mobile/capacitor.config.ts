import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'cc.cardradar.mobile',
  appName: 'CardRadar 卡带雷达',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
};

export default config;
