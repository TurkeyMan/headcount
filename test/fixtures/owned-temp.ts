// Cleanup guard shared by the automated and manual synthetic ticket fixtures.
import * as path from 'node:path';
type Paths=Pick<typeof path,'resolve'|'dirname'|'basename'>;
export function isOwnedFixtureHome(home:string,temp:string,prefix:string,paths:Paths=path){
  const target=paths.resolve(home),root=paths.resolve(temp);
  return paths.dirname(target)===root&&paths.basename(target).startsWith(prefix);
}
