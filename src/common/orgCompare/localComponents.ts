import * as path from 'node:path';
import { SfProject } from '@salesforce/core';
import { ComponentSet, ForceIgnore, MetadataResolver, NodeFSTreeContainer, type RegistryAccess, type SourceComponent } from '@salesforce/source-deploy-retrieve';
import { t } from '../utils/i18n.js';
import { validateXmlFile } from './compareContent.js';
import { separatedTypesOf } from './metadataRegistry.js';

export interface LocalComponents {
  // Parents and children, without those of the failed types
  components: SourceComponent[];
  // Components left out by .forceignore
  ignoredComponents: SourceComponent[];
  // Types with a broken file, and the reason
  failedTypes: Map<string, string>;
}

const META_XML = '-meta.xml';
// Types that source-deploy-retrieve accepts without their -meta.xml file, although Salesforce requires it
const TYPES_NEEDING_META_XML = ['LightningComponentBundle', 'AuraDefinitionBundle', 'StaticResource'];

interface PackageFiles {
  kept: string[];
  ignored: string[];
  ignoredFolders: Set<string>;
}

// source-deploy-retrieve refuses a bundle whose files are all ignored, but skips one whose folder is empty
class ProjectTree extends NodeFSTreeContainer {
  public constructor(private readonly ignoredFolders: Set<string>) {
    super();
  }

  public readDirectory(folder: string): string[] {
    return this.ignoredFolders.has(path.normalize(folder)) ? [] : super.readDirectory(folder);
  }
}

export async function readLocalComponents(projectDir: string, registry: RegistryAccess): Promise<LocalComponents> {
  const project = await SfProject.resolve(projectDir);
  const packageFolders = project.getUniquePackageDirectories().map((directory) => path.join(directory.fullPath, '.'));
  const files: PackageFiles = { kept: [], ignored: [], ignoredFolders: new Set() };
  for (const folder of packageFolders) {
    sortFiles(folder, ForceIgnore.findAndCreate(folder), files);
  }

  const parents = ComponentSet.fromSource({ fsPaths: packageFolders, registry, tree: new ProjectTree(files.ignoredFolders) }).getSourceComponents().toArray();
  const failedTypes = findMissingMetaXml(withoutContentFiles(files.kept, parents), registry);
  const components: SourceComponent[] = [];
  for (const parent of parents) {
    if (!parent.xml && TYPES_NEEDING_META_XML.includes(parent.type.name)) {
      failedTypes.set(parent.type.name, missingMetaXml(parent.content ?? parent.fullName));
    }
    // The project says that it has one file per child, but this file still holds them all
    for (const type of separatedTypesOf(parent.type.name, registry)) {
      failedTypes.set(type.name, t('orgCompareReasonNotSplit', { file: parent.xml ?? parent.fullName, type: type.name }));
    }
    try {
      // getChildren() accepts a malformed file or another main tag, and silently leaves out children
      if (parent.type.children && parent.xml && !parent.content) {
        await validateXmlFile(parent.xml);
        if (!(parent.type.name in (await parent.parseXml()))) {
          throw new Error(t('orgCompareReasonWrongFile', { file: parent.xml, type: parent.type.name }));
        }
      }
      components.push(parent, ...parent.getChildren());
    } catch (error) {
      const heldTypes = Object.values(parent.type.children?.types ?? {});
      [parent.type, ...heldTypes].forEach((type) => failedTypes.set(type.name, (error as Error).message));
    }
  }
  return {
    components: components.filter((component) => !failedTypes.has(component.type.name)),
    ignoredComponents: findIgnoredComponents(files.ignored, components, registry),
    failedTypes,
  };
}

// Returns true when the folder holds a file that is not ignored
function sortFiles(folder: string, forceIgnore: ForceIgnore, files: PackageFiles): boolean {
  const tree = new NodeFSTreeContainer();
  let hasKeptFile = false;
  for (const entry of tree.readDirectory(folder)) {
    const fullPath = path.join(folder, entry);
    if (!tree.isDirectory(fullPath)) {
      const isIgnored = forceIgnore.denies(fullPath);
      (isIgnored ? files.ignored : files.kept).push(fullPath);
      hasKeptFile = hasKeptFile || !isIgnored;
    } else if (entry !== 'node_modules' || !forceIgnore.denies(fullPath)) {
      hasKeptFile = sortFiles(fullPath, forceIgnore, files) || hasKeptFile;
    }
  }
  if (!hasKeptFile) {
    files.ignoredFolders.add(folder);
  }
  return hasKeptFile;
}

// The files inside a static resource or another bundle can have any name and extension
function withoutContentFiles(files: string[], components: SourceComponent[]): string[] {
  const contents = new Set(components.filter((component) => !component.type.children).map((component) => component.content));
  const isContent = (fileOrFolder: string): boolean => {
    const folder = path.dirname(fileOrFolder);
    return contents.has(fileOrFolder) || (folder !== fileOrFolder && isContent(folder));
  };
  return files.filter((file) => !isContent(file));
}

// source-deploy-retrieve silently skips a class, a trigger or a page without its -meta.xml file
function findMissingMetaXml(keptFiles: string[], registry: RegistryAccess): Map<string, string> {
  const tree = new NodeFSTreeContainer();
  const failedTypes = new Map<string, string>();
  for (const file of keptFiles) {
    const type = registry.getTypeBySuffix(path.extname(file).slice(1));
    const needsMetaXml = type?.strategies?.adapter === 'matchingContentFile' && path.dirname(file).split(path.sep).includes(type.directoryName);
    if (needsMetaXml && !tree.exists(`${file}${META_XML}`)) {
      failedTypes.set(type.name, missingMetaXml(file));
    }
  }
  return failedTypes;
}

function findIgnoredComponents(ignoredFiles: string[], keptComponents: SourceComponent[], registry: RegistryAccess): SourceComponent[] {
  const resolver = new MetadataResolver(registry, undefined, false);
  const keptKeys = new Set(keptComponents.map(componentKey));
  const ignored = new Map<string, SourceComponent>();
  for (const file of ignoredFiles.filter((ignoredFile) => ignoredFile.endsWith(META_XML))) {
    let found: SourceComponent[];
    try {
      found = resolver.getComponentsFromPath(file).flatMap((component) => [component, ...component.getChildren()]);
    } catch {
      // Only ignored files are read here, and one that can not be understood names no item to leave out
      continue;
    }
    found.filter((component) => !keptKeys.has(componentKey(component))).forEach((component) => ignored.set(componentKey(component), component));
  }
  return [...ignored.values()];
}

function componentKey(component: SourceComponent): string {
  return `${component.type.name}:${component.fullName}`;
}

function missingMetaXml(file: string): string {
  return t('orgCompareReasonNoMetaXml', { file, suffix: META_XML });
}
