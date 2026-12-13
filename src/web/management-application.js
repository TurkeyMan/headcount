// Explicit app-owned lifetime, separate from selection and mounted views.
import {createCompanyBinding} from './company-binding.js';
import {createCompanyMessageState,createCompanyMessageHttpTransport,createCompanyToolHttpTransport} from './company-message-transport.js';
import {createManagementRecoverySource} from './management-recovery.js';
import {mountMessageOutcomes} from './message-workspace.js';

export function createManagementApplication({request,state=createCompanyMessageState()}) {
  if(typeof request!=='function')throw Error('Trusted credential request required');
  const tools=createCompanyToolHttpTransport({state,request}),messages=createCompanyMessageHttpTransport({state,request});
  const recovery=createManagementRecoverySource({observations:tools.observations,reconcile:tools.reconcile});
  let activeBinding,outcomesView,outcomesHost;
  return {state,tools,messages,recovery,acceptsRequest:value=>value===request,
    bind(options){
      if(options.request&&options.request!==request)throw Error('Cannot replace the trusted credential request');
      if(options.state&&options.state!==state)throw Error('Cannot replace app-owned state');
      activeBinding?.dispose();
      activeBinding=createCompanyBinding({...options,request,state,transports:{state,tools,messages},
        onOperationState:()=>recovery.refresh()});
      recovery.refresh();return activeBinding;
    },
    mountOutcomes(host){
      if(outcomesView){if(host!==outcomesHost)throw Error('One app-owned outcome host required');return outcomesView;}
      outcomesHost=host;outcomesView=mountMessageOutcomes({host,recoverySources:[recovery]});return outcomesView;
    },
    // Presentation disposal never clears state/recovery or cancels accepted writes.
    disposeView(){outcomesView?.dispose();outcomesView=null;outcomesHost=null;},
  };
}
