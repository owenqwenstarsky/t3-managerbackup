/** Settings → Environment resources. */
import { EnvironmentResourcesCard } from "../../components/EnvResources";
import { SettingsGate } from "./shared";



export default function Section() {
  return <SettingsGate>{(s) => <EnvironmentResourcesCard s={s} />}</SettingsGate>;
}
