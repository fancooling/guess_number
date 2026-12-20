import { Injectable, OnModuleDestroy } from '@nestjs/common';
import {
  Firestore,
  CollectionReference,
  DocumentReference,
  Transaction,
} from '@google-cloud/firestore';

@Injectable()
export class FirestoreService implements OnModuleDestroy {
  readonly db: Firestore;

  constructor() {
    this.db = new Firestore({
      projectId:
        process.env['GCP_PROJECT_ID'] ||
        process.env['GOOGLE_CLOUD_PROJECT'] ||
        'home-cloud-470623',
      ignoreUndefinedProperties: true,
    });
  }

  collection(path: string): CollectionReference {
    return this.db.collection(path);
  }

  doc(path: string): DocumentReference {
    return this.db.doc(path);
  }

  runTransaction<T>(
    updateFunction: (transaction: Transaction) => Promise<T>,
  ): Promise<T> {
    return this.db.runTransaction(updateFunction);
  }

  async onModuleDestroy(): Promise<void> {
    await this.db.terminate();
  }
}
