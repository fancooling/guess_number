import { Injectable } from '@nestjs/common';
import { App, getApps, initializeApp } from 'firebase-admin/app';
import { DecodedIdToken, getAuth } from 'firebase-admin/auth';

@Injectable()
export class FirebaseAuthAdminService {
  private app: App | null = null;

  private getApp(): App {
    if (this.app) {
      return this.app;
    }

    const existing = getApps();
    if (existing.length > 0) {
      this.app = existing[0];
      return this.app;
    }

    const projectId =
      process.env['GCP_PROJECT_ID'] ||
      process.env['GOOGLE_CLOUD_PROJECT'] ||
      'home-cloud-470623';

    this.app = initializeApp({ projectId });
    return this.app;
  }

  async verifyIdToken(idToken: string): Promise<DecodedIdToken> {
    return getAuth(this.getApp()).verifyIdToken(idToken);
  }
}
