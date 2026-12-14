import '../shims/install';
jest.mock('expo-secure-store', () => require('../local/testing/fakeDevice').fakeSecureStore());
jest.mock('expo-file-system', () => require('../local/testing/fakeDevice').fakeFileSystem());

import { nativeOutboxDeps } from './outboxStore';

const { files } = jest.requireMock('expo-file-system') as { files: Map<string, Uint8Array> };

it('finds waiting photos again after an app update moved the app folder', async () => {
  const folder = 'file:///documents/photo-outbox';
  files.set(`${folder}/a.jpg`, new Uint8Array([1]));
  files.set(`${folder}/a.thumb.jpg`, new Uint8Array([2]));
  const old = 'file:///var/mobile/OLD-CONTAINER/Documents/photo-outbox';
  files.set(
    `${folder}/outbox.json`,
    new TextEncoder().encode(
      JSON.stringify([
        { id: '1', photoUri: `${old}/a.jpg`, thumbUri: `${old}/a.thumb.jpg` },
        { id: '2', photoUri: `${old}/gone.jpg`, thumbUri: `${old}/gone.thumb.jpg` },
      ])
    )
  );
  expect(await nativeOutboxDeps.load()).toEqual([{ id: '1', photoUri: `${folder}/a.jpg`, thumbUri: `${folder}/a.thumb.jpg` }]);
});
