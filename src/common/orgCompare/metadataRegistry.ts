import { registry as standardMetadataRegistry, RegistryAccess, type MetadataType } from '@salesforce/source-deploy-retrieve';

/** Without any argument, RegistryAccess would follow the project of the current folder */
export const STANDARD_REGISTRY = new RegistryAccess(standardMetadataRegistry);

/** The types and their files, for both sides of a comparison: those of the project when there is one */
export function createRegistry(projectDir: string | null): RegistryAccess {
  return projectDir === null ? STANDARD_REGISTRY : new RegistryAccess(undefined, projectDir);
}

/** Undefined for a type that the registry only names, such as ObjectSettings in decomposePermissionSetBeta2 */
export function findType(name: string, registry: RegistryAccess): MetadataType | undefined {
  try {
    return registry.getTypeByName(name);
  } catch {
    return undefined;
  }
}

/** The types held by another one, even when a project option makes them types of their own, as with one file per label */
export function childTypesOf(typeName: string, registry: RegistryAccess): MetadataType[] {
  const children = heldTypes(findType(typeName, registry));
  return [...children, ...separatedTypesOf(typeName, registry)];
}

/** The standard children of a type that a project option takes out of it */
export function separatedTypesOf(typeName: string, registry: RegistryAccess): MetadataType[] {
  const heldNames = heldTypes(findType(typeName, registry)).map((type) => type.name);
  return heldTypes(findType(typeName, STANDARD_REGISTRY))
    .filter((type) => !heldNames.includes(type.name))
    .flatMap((type) => findType(type.name, registry) ?? []);
}

function heldTypes(type: MetadataType | undefined): MetadataType[] {
  return Object.values(type?.children?.types ?? {});
}
