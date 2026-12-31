import { describe, expect, it } from 'vitest';
import { labelOf, relationshipOf } from '../../src/modules/graph/graph-store.ts';

describe('labelOf', () => {
  it.each([
    ['ec2:instance', 'Ec2Instance'],
    ['ec2:internet-gateway', 'Ec2InternetGateway'],
  ])('%s becomes %s', (type, label) => {
    expect(labelOf(type)).toBe(label);
  });

  it('lets only letters and digits through, and never starts with a digit', () => {
    expect(labelOf('weird`) DETACH DELETE n //')).toBe('WeirdDETACHDELETEN');
    expect(labelOf('9lives:cat')).toBe('T9livesCat');
    expect(labelOf('')).toBe('T');
  });
});

describe('relationshipOf', () => {
  it('uses-security-group becomes USES_SECURITY_GROUP', () => {
    expect(relationshipOf('uses-security-group')).toBe('USES_SECURITY_GROUP');
  });

  it('lets only letters, digits and underscores through', () => {
    expect(relationshipOf('x`]->(t) DELETE t //')).toBe('X_T_DELETE_T_');
    expect(relationshipOf('1st')).toBe('R_1ST');
  });
});
