/**
 * The recording wallet providers of the sandbox isolation test, unchanged: they sit at the same
 * leaves here, and record every id a provider call names. Re-exported so this folder does not
 * depend on the sandbox tests by path in more than one place (that folder is due to be retired).
 */
export {
  providerCalls,
  RecordingApple,
  RecordingGoogle,
  RecordingRefreshChannel,
  type ProviderCall
} from "../sandbox/isolation-fakes";
