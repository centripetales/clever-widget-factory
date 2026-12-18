import { useOrganization } from '@/hooks/useOrganization';
import { Building2, ChevronDown, Check } from 'lucide-react';
import { useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Button } from '@/components/ui/button';

export function OrganizationSwitcher() {
  const {
    organization,
    accessibleOrganizations,
    switchOrganization,
    canSwitchOrganization,
  } = useOrganization();

  if (!canSwitchOrganization || accessibleOrganizations.length <= 1) {
    return null;
  }

  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="gap-2 max-w-[200px]">
          <Building2 className="h-4 w-4 shrink-0" />
          <span className="truncate">{organization?.name || 'Select Org'}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[260px] max-w-[calc(100vw-1rem)] p-0">
        <Command>
          <CommandInput placeholder="Search organizations..." />
          <CommandList className="max-h-[50vh]">
            <CommandEmpty>No organization found.</CommandEmpty>
            {accessibleOrganizations.map((org) => (
              <CommandItem
                key={org.id}
                value={`${org.name} ${org.subdomain ?? ''}`}
                onSelect={() => {
                  switchOrganization(org.id);
                  setOpen(false);
                }}
                className="flex items-center justify-between"
              >
                <div className="flex flex-col">
                  <span className="font-medium">{org.name}</span>
                  {org.subdomain && (
                    <span className="text-xs text-muted-foreground">{org.subdomain}</span>
                  )}
                </div>
                {organization?.id === org.id && (
                  <Check className="h-4 w-4 shrink-0 text-primary" />
                )}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
