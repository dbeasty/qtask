import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addablePhotoRoles, canChangePhoto, fitWithin, photosOnNode, type Attachment } from './attachments';

describe('photo helpers', () => {
  it('offers each role only what the server allows', () => {
    assert.equal(addablePhotoRoles({ canEdit: true, canUpdateStatus: true }).length, 6);
    assert.deepEqual(addablePhotoRoles({ canEdit: false, canUpdateStatus: true }), ['purchased', 'receipt', 'location']);
    assert.deepEqual(addablePhotoRoles({ canEdit: false, canUpdateStatus: false }), []);
    assert.equal(canChangePhoto({ canEdit: false, canUpdateStatus: true }, { createdBy: 'me' }, 'me'), true);
    assert.equal(canChangePhoto({ canEdit: false, canUpdateStatus: true }, { createdBy: 'you' }, 'me'), false);
  });

  it('scales the long edge down and never up', () => {
    assert.deepEqual(fitWithin(4032, 3024, 1600), { width: 1600, height: 1200 });
    assert.deepEqual(fitWithin(3024, 4032, 320), { width: 240, height: 320 });
    assert.deepEqual(fitWithin(800, 600, 1600), { width: 800, height: 600 });
  });

  it('picks the photos of one node', () => {
    const photo = (subtaskPath: string[]) => ({ subtaskPath }) as Attachment;
    const photos = [photo([]), photo(['a']), photo(['a', 'b'])];
    assert.equal(photosOnNode(photos, []).length, 1);
    assert.equal(photosOnNode(photos, ['a']).length, 1);
    assert.equal(photosOnNode(photos, ['a', 'b']).length, 1);
  });
});
