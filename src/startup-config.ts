import {existsSync,readFileSync} from 'node:fs';

/** One immutable startup read; consumers validate their own independent keys. */
export type StartupConfig = {value: Readonly<Record<string,unknown>>; error?: Error};
export function readStartupConfig(path:string):StartupConfig {
  try {
    const value:unknown=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):{};
    if(!value||typeof value!=='object'||Array.isArray(value))throw Error('config.json must contain an object');
    return {value:Object.freeze({...value})};
  }catch(error){return {value:Object.freeze({}),error:error instanceof Error?error:Error('Cannot read config.json')};}
}
