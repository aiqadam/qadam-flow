import { Trigger } from './trigger/trigger';
import { Action } from './action/action';
import {
  EventPayload,
  ParseEventResponse,
  QadamCategory,
  qadamVersionParser,
} from '@aiqadam/shared';
import { QadamBase, QadamMetadata} from './qadam-metadata';
import { QadamAuthProperty } from './property/authentication';
import { ServerContext } from './context';
import { ContextVersion, LATEST_CONTEXT_VERSION, MINIMUM_SUPPORTED_RELEASE_AFTER_LATEST_CONTEXT_VERSION } from './context/versioning';



export class Qadam<Auth extends QadamAuthProperty | QadamAuthProperty[] | undefined = QadamAuthProperty>
  implements Omit<QadamBase, 'version' | 'name'>
{
  private readonly _actions: Record<string, Action> = {};
  private readonly _triggers: Record<string, Trigger> = {};
  // this method didn't exist in older version
  public getContextInfo: (() => { version: ContextVersion } )| undefined = () => ({ version: LATEST_CONTEXT_VERSION });
  constructor(
    public readonly displayName: string,
    public readonly logoUrl: string,
    public readonly authors: string[],
    public readonly events: QadamEventProcessors | undefined,
    actions: Action[],
    triggers: Trigger[],
    public readonly categories: QadamCategory[],
    public readonly auth?: Auth,
    public readonly minimumSupportedRelease: string = MINIMUM_SUPPORTED_RELEASE_AFTER_LATEST_CONTEXT_VERSION,
    public readonly maximumSupportedRelease?: string,
    public readonly description = '',
  ) {
    if (!isValidFloor(minimumSupportedRelease) || isSemverLessThan(minimumSupportedRelease, MINIMUM_SUPPORTED_RELEASE_AFTER_LATEST_CONTEXT_VERSION)) {
      this.minimumSupportedRelease = MINIMUM_SUPPORTED_RELEASE_AFTER_LATEST_CONTEXT_VERSION;
    }
    actions.forEach((action) => (this._actions[action.name] = action));
    triggers.forEach((trigger) => (this._triggers[trigger.name] = trigger));
  }


  metadata(): BackwardCompatibleQadamMetadata {
    return {
      displayName: this.displayName,
      logoUrl: this.logoUrl,
      actions: this._actions,
      triggers: this._triggers,
      categories: this.categories,
      description: this.description,
      authors: this.authors,
      auth: this.auth,
      minimumSupportedRelease: this.minimumSupportedRelease,
      maximumSupportedRelease: this.maximumSupportedRelease,
      contextInfo: this.getContextInfo?.()
    };
  }

  getAction(actionName: string): Action | undefined {
    return this._actions[actionName];
  }

  getTrigger(triggerName: string): Trigger | undefined {
    return this._triggers[triggerName];
  }

  actions() {
    return this._actions;
  }

  triggers() {
    return this._triggers;
  }
}

export const createQadam = <Auth extends QadamAuthProperty | QadamAuthProperty[] | undefined>(
  params: CreateQadamParams<Auth>
) => {
  if(params.auth && Array.isArray(params.auth)) {
    const isUnique = params.auth.every((auth, index, self) =>
      index === self.findIndex((t) => t.type === auth.type)
    );
    if(!isUnique) {
     throw new Error('Auth properties must be unique by type');
    }
  }
  return new Qadam<Auth>(
    params.displayName,
    params.logoUrl,
    params.authors ?? [],
    params.events,
    params.actions,
    params.triggers,
    params.categories ?? [],
    params.auth,
    params.minimumSupportedRelease,
    params.maximumSupportedRelease,
    params.description,
  );
};

type CreateQadamParams<
  Auth extends QadamAuthProperty | QadamAuthProperty[] | undefined = undefined
> = {
  displayName: string;
  logoUrl: string;
  authors: string[];
  description?: string;
  auth: Auth | undefined;
  events?: QadamEventProcessors;
  minimumSupportedRelease?: string;
  maximumSupportedRelease?: string;
  actions: Action[];
  triggers: Trigger[];
  categories?: QadamCategory[];
};

type QadamEventProcessors = {
  parseAndReply: (ctx: { payload: EventPayload, server: Omit<ServerContext, 'token' | 'apiUrl'> }) => ParseEventResponse;
  verify: (ctx: {
    webhookSecret: string | Record<string, string>;
    payload: EventPayload;
    appWebhookUrl: string;
  }) => boolean;
};

type BackwardCompatibleQadamMetadata = Omit<QadamMetadata, 'name' | 'version' | 'authors' | 'i18n' | 'getContextInfo'> & {
  authors?: QadamMetadata['authors']
  i18n?: QadamMetadata['i18n']
}

// A floor is a release `x.y.z` or a snapshot `x.y.z-main.<n>` of the release a qadam ships in
// (ADR-0008). Anything else falls back to the framework's floor. Replacing a snapshot floor with
// that lower floor would silently offer the qadam to releases it does not support.
function isValidFloor(version: string): boolean {
  return qadamVersionParser.parse({ version }) !== null;
}

// Semver order for the two forms: by x.y.z, then a snapshot below its release, then by <n>.
function isSemverLessThan(a: string, b: string): boolean {
  const pa = qadamVersionParser.parse({ version: a });
  const pb = qadamVersionParser.parse({ version: b });
  if (pa === null || pb === null) return false;
  if (pa.major !== pb.major) return pa.major < pb.major;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch;
  if (pa.snapshot === pb.snapshot) return false;
  if (pa.snapshot === null) return false;
  if (pb.snapshot === null) return true;
  return pa.snapshot < pb.snapshot;
}

