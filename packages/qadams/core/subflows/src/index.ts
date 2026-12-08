import { createQadam, QadamAuth, QadamCategory } from '@aiqadam/qadams-framework';
import { callFlow } from './lib/actions/call-flow';
import { callFlowForEach } from './lib/actions/call-flow-for-each';
import { callableFlow } from './lib/triggers/callable-flow';
import { response } from './lib/actions/respond';

export const flows = createQadam({
  displayName: 'Sub Flows',
  description: 'Trigger and call another sub flow.',
  auth: QadamAuth.None(),
  // Call Flow sends the calling engine's token from 0.5.0; only a platform that verifies and strips
  // it (ADR-0007, #1067) may receive it, or the token would land in the sub-flow's stored payload.
  // 2.0.0-main.2629 is the first build of `main` with that check (ADR-0008).
  minimumSupportedRelease: '2.0.0-main.2629',
  categories: [QadamCategory.CORE, QadamCategory.FLOW_CONTROL],
  logoUrl: '/assets/qadams/new-core/subflows.svg',
  authors: ['hazemadelkhalel'],
  actions: [callFlow, callFlowForEach, response],
  triggers: [callableFlow],
});
