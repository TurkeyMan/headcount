import type {Harness} from './harness.ts';
import {readCompany} from './company-registration.ts';
import {createPrStatusCache,type PrObserver} from './pr-status.ts';
import {createGithubPrStatusObserver} from './github-pr-status.ts';
import type {StartupConfig} from './startup-config.ts';

/** Caller owns this cache. Config cannot choose company, repository, workflow or credentials. */
export function openStartupPrStatuses(h:Harness,config:StartupConfig,expectedCompanyId:string,
  options:{observe?:PrObserver;log?:(message:string)=>void}={}) {
  const log=options.log??console.info;
  const off=(reason:string)=>{log('[web] GitHub PR status off: '+reason);return undefined;};
  if(config.error)return off('startup config unavailable');
  if(config.value.githubPrStatuses!==true)return off('explicit opt-in absent');
  if(!expectedCompanyId||h.context.id!==expectedCompanyId)return off('company identity mismatch');
  try {
    const record=readCompany(h.db);
    if(!record||record.id!==expectedCompanyId)return off('verified company registration missing');
    const cache=createPrStatusCache({repositories:[{companyId:expectedCompanyId,owner:'TurkeyMan',repository:'headcount',repositoryId:1494069525,
      workflowId:452088994,workflowPath:'.github/workflows/full-suite.yml',workflowBlob:'8d6d00ba328c5014e7c4ab34951e316b610d7c07',jobName:'Linux landing suite',appId:15368}],
      observe:options.observe??createGithubPrStatusObserver()});
    log('[web] GitHub PR status enabled for the verified Headcount company and pinned public repository');
    return cache;
  }catch{return off('registration or observer validation failed');}
}
