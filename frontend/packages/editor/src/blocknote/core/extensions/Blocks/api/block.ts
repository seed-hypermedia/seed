import {Attribute, Node} from '@tiptap/core'
import {TagParseRule} from '@tiptap/pm/model'
import {BlockNoteDOMAttributes} from '../../..'
import {BlockConfig, BlockSchema, PropSchema, TipTapNode, TipTapNodeConfig} from './blockTypes'

export function camelToDataKebab(str: string): string {
  return 'data-' + str.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()
}

// Function that uses the 'propSchema' of a blockConfig to create a TipTap
// node's `addAttributes` property.
export function propsToAttributes<
  BType extends string,
  PSchema extends PropSchema,
  ContainsInlineContent extends boolean,
  BSchema extends BlockSchema,
  BParseRules extends TagParseRule[],
>(blockConfig: Omit<BlockConfig<BType, PSchema, ContainsInlineContent, BSchema, BParseRules>, 'render'>) {
  const tiptapAttributes: Record<string, Attribute> = {}

  Object.entries(blockConfig.propSchema).forEach(([name, spec]) => {
    tiptapAttributes[name] = {
      default: spec.default,
      keepOnSplit: true,
      // Props are displayed in kebab-case as HTML attributes. If a prop's
      // value is the same as its default, we don't display an HTML
      // attribute for it.
      parseHTML: (element) => element.getAttribute(camelToDataKebab(name)),
      renderHTML: (attributes) =>
        attributes[name] !== spec.default
          ? {
              [camelToDataKebab(name)]: attributes[name],
            }
          : {},
    }
  })

  return tiptapAttributes
}

// Function that uses the 'parse' function of a blockConfig to create a
// TipTap node's `parseHTML` property. This is only used for parsing content
// from the clipboard.
export function parse<
  BType extends string,
  PSchema extends PropSchema,
  ContainsInlineContent extends boolean,
  BSchema extends BlockSchema,
  BParseRules extends TagParseRule[],
>(blockConfig: Omit<BlockConfig<BType, PSchema, ContainsInlineContent, BSchema, BParseRules>, 'render'>) {
  const rules: TagParseRule[] = []
  if (blockConfig.parseHTML && blockConfig.parseHTML.length > 0) {
    blockConfig.parseHTML.forEach((rule) => {
      rules.push(rule)
    })
  }
  rules.push({
    tag: 'div[data-content-type=' + blockConfig.type + ']',
    priority: 999,
  })
  return rules
}

// Function that uses the 'render' function of a blockConfig to create a
// TipTap node's `renderHTML` property. Since custom blocks use node views,
// this is only used for serializing content to the clipboard.
export function render<
  BType extends string,
  PSchema extends PropSchema,
  ContainsInlineContent extends boolean,
  BSchema extends BlockSchema,
  BParseRules extends TagParseRule[],
>(
  blockConfig: Omit<BlockConfig<BType, PSchema, ContainsInlineContent, BSchema, BParseRules>, 'render'>,
  HTMLAttributes: Record<string, any>,
) {
  // Create blockContent element
  const blockContent = document.createElement('div')
  // Add blockContent HTML attribute
  blockContent.setAttribute('data-content-type', blockConfig.type)
  // Add props as HTML attributes in kebab-case with "data-" prefix
  for (const [attribute, value] of Object.entries(HTMLAttributes)) {
    blockContent.setAttribute(attribute, value)
  }

  // TODO: This only works for content copied within BlockNote.
  // Creates contentDOM element to serialize inline content into.
  let contentDOM: HTMLDivElement | undefined
  if (blockConfig.containsInlineContent) {
    contentDOM = document.createElement('div')
    blockContent.appendChild(contentDOM)
  } else {
    contentDOM = undefined
  }

  return contentDOM !== undefined
    ? {
        dom: blockContent,
        contentDOM: contentDOM,
      }
    : {
        dom: blockContent,
      }
}

export function createTipTapBlock<
  Type extends string,
  Options extends {
    domAttributes?: BlockNoteDOMAttributes
  } = {
    domAttributes?: BlockNoteDOMAttributes
  },
  Storage = any,
>(config: TipTapNodeConfig<Type, Options, Storage>): TipTapNode<Type, Options, Storage> {
  // Type cast is needed as Node.name is mutable, though there is basically no
  // reason to change it after creation. Alternative is to wrap Node in a new
  // class, which I don't think is worth it since we'd only be changing 1
  // attribute to be read only.
  return Node.create<Options, Storage>({
    ...config,
    group: 'block',
  }) as TipTapNode<Type, Options, Storage>
}
