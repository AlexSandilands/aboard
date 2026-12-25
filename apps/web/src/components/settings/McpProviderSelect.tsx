import { AgentHarness } from "@repo/contracts";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { AUTOMATIC } from "./providers.logic";

/** Which provider's MCP servers a ticket system or an automation uses: Automatic (null), or one (mcpProviderSelect). */
export function McpProviderSelect({
  items,
  value,
  onChange,
  label,
}: {
  items: { value: string; label: string }[];
  value: AgentHarness | null;
  onChange: (provider: AgentHarness | null) => void;
  label: string;
}) {
  return (
    <Select
      items={items}
      value={value ?? AUTOMATIC}
      onValueChange={(next) => onChange(AgentHarness.safeParse(next).data ?? null)}
    >
      <SelectTrigger size="sm" className="sm:w-72" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
