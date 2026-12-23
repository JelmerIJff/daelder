import path from 'node:path';

// Documents written by integration tests go to a throwaway folder, not to ./storage.
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.resolve(import.meta.dirname, '../../test-storage');
