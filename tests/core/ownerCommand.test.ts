import { describe, expect, it } from 'vitest';
import { parseOwnerCommand, type OwnerCommand } from '../../src/core/ownerCommand.js';

const cases: Array<[string, string, OwnerCommand | null]> = [
  ['approve', '/approve', { action: 'approve' }],
  ['accept', '/accept', { action: 'accept' }],
  ['ran', '/ran', { action: 'ran' }],
  ['merge', '/merge', { action: 'merge' }],
  ['cancel with a reason', '/cancel scope dropped', { action: 'cancel', reason: 'scope dropped' }],
  ['upper case', '/APPROVE', { action: 'approve' }],
  ['mixed case cancel', '/Cancel Not needed', { action: 'cancel', reason: 'Not needed' }],
  ['text after the command', '/approve thanks, looks good', { action: 'approve' }],
  ['tab after the command', '/accept\tthanks', { action: 'accept' }],
  ['surrounding whitespace', '   /approve   ', { action: 'approve' }],
  ['leading blank lines', '\n\n  \n/approve', { action: 'approve' }],
  ['CRLF line endings', '/approve\r\nthanks', { action: 'approve' }],
  ['cancel reason is trimmed to its line', '/cancel   too late  \nmore text', { action: 'cancel', reason: 'too late' }],
  ['more text on later lines', '/ran\n\nran it just now', { action: 'ran' }],
  ['cancel without a reason', '/cancel', null],
  ['cancel with a blank reason', '/cancel    \nbecause', null],
  ['a longer word', '/approved', null],
  ['a longer word with a reason', '/cancelled by me', null],
  ['a different command', '/deploy', null],
  ['no slash', 'approve', null],
  ['a slash before whitespace', '/ approve', null],
  ['not on the first line', 'Looks good.\n/approve', null],
  ['quoted', '> /approve', null],
  ['quoted with a reply', '> /approve\nno, wait', null],
  ['inside a sentence', 'please /approve this', null],
  ['inline code', '`/approve`', null],
  ['empty', '', null],
  ['only whitespace', ' \n \t\n', null],
];

describe('parseOwnerCommand', () => {
  it.each(cases)('%s', (_name, body, expected) => {
    expect(parseOwnerCommand(body)).toEqual(expected);
  });

  it('reads the type of a type-change approval, /approve type <id>, in any letter case', () => {
    expect(parseOwnerCommand('/approve type artifact')).toEqual({ action: 'approve', typeId: 'artifact' });
    expect(parseOwnerCommand('/Approve TYPE Production-Data  ok\nthanks')).toEqual({
      action: 'approve',
      typeId: 'production-data',
    });
    expect(parseOwnerCommand('/approve type')).toEqual({ action: 'approve', typeId: '' });
    expect(parseOwnerCommand('/approve typescript')).toEqual({ action: 'approve' });
    expect(parseOwnerCommand('/approve the type change')).toEqual({ action: 'approve' });
  });

  it('gives no reason for commands that take none', () => {
    expect(parseOwnerCommand('/approve because')).not.toHaveProperty('reason');
  });

  describe('the issue the owner names', () => {
    it.each<[string, OwnerCommand]>([
      ['/approve 11', { action: 'approve', issue: 11 }],
      ['/approve #11', { action: 'approve', issue: 11 }],
      ['/accept #7', { action: 'accept', issue: 7 }],
      ['/ran 11', { action: 'ran', issue: 11 }],
      ['/Approve   11   \nthanks', { action: 'approve', issue: 11 }],
      ['/APPROVE\t#3', { action: 'approve', issue: 3 }],
      ['/approve 11 thanks', { action: 'approve', issue: 11 }],
      ['/approve #11 thanks, looks good', { action: 'approve', issue: 11 }],
      ['/accept 7\tok', { action: 'accept', issue: 7 }],
      ['/approve 11.', { action: 'approve', issue: 11 }],
      ['/approve #11,', { action: 'approve', issue: 11 }],
      ['/accept 7!', { action: 'accept', issue: 7 }],
      ['/ran 11?', { action: 'ran', issue: 11 }],
      ['/approve 11) thanks', { action: 'approve', issue: 11 }],
      ['/approve 11. Thanks', { action: 'approve', issue: 11 }],
      ['/approve 11, thanks', { action: 'approve', issue: 11 }],
      ['/approve #11;', { action: 'approve', issue: 11 }],
      ['/approve 11:', { action: 'approve', issue: 11 }],
      ['/approve 11...', { action: 'approve', issue: 11 }],
    ])('reads %s', (body, expected) => {
      expect(parseOwnerCommand(body)).toEqual(expected);
    });

    it('names no issue for a bare command, or for words that do not start with a number', () => {
      expect(parseOwnerCommand('/approve')).not.toHaveProperty('issue');
      expect(parseOwnerCommand('/accept')).not.toHaveProperty('issue');
      expect(parseOwnerCommand('/ran')).not.toHaveProperty('issue');
      expect(parseOwnerCommand('/approve thanks')).toEqual({ action: 'approve' });
      expect(parseOwnerCommand('/approve -1')).toEqual({ action: 'approve' });
    });

    it.each([
      '/approve 0',
      '/approve #0',
      '/approve 11a',
      '/approve 1.5',
      '/approve 11.5',
      '/approve #11x',
      '/approve 11.a',
      '/approve #x',
      '/approve #',
      '/accept # 7',
      '/ran 007x',
      '/approve 99999999999999999999',
    ])('reads %s as a command whose task number cannot be read, never as one for the resolved task', body => {
      const command = parseOwnerCommand(body);
      expect(command).not.toBeNull();
      expect(command).toHaveProperty('unreadableIssue', true);
      expect(command).not.toHaveProperty('issue');
      expect(command).not.toHaveProperty('typeId');
    });

    it('keeps the rest of a /cancel line as its reason, not an issue', () => {
      expect(parseOwnerCommand('/cancel 11')).toEqual({ action: 'cancel', reason: '11' });
      expect(parseOwnerCommand('/cancel #11')).toEqual({ action: 'cancel', reason: '#11' });
    });

    it('leaves /merge alone', () => {
      expect(parseOwnerCommand('/merge 11')).toEqual({ action: 'merge' });
    });

    it('keeps /approve type <id> a type-change approval, never an issue', () => {
      expect(parseOwnerCommand('/approve type spike')).toEqual({ action: 'approve', typeId: 'spike' });
      expect(parseOwnerCommand('/approve type 11')).toEqual({ action: 'approve', typeId: '11' });
    });
  });
});
