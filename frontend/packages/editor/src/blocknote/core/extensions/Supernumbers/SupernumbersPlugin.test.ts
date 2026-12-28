// @vitest-environment jsdom
import {Schema} from 'prosemirror-model'
import {EditorState} from 'prosemirror-state'
import {EditorView} from 'prosemirror-view'
import {expect, it} from 'vitest'
import {createSupernumbersPlugin, supernumbersPluginKey} from './SupernumbersPlugin'

it('updates the visible reference number and source description when counts change', () => {
  const schema = new Schema({
    nodes: {
      doc: {content: 'blockNode'},
      blockNode: {content: 'paragraph', attrs: {id: {default: 'block'}}, toDOM: () => ['div', 0]},
      paragraph: {content: 'text*', toDOM: () => ['p', 0]},
      text: {},
    },
  })
  const view = new EditorView(document.createElement('div'), {
    state: EditorState.create({schema, plugins: [createSupernumbersPlugin()]}),
  })
  const setCounts = (comments: number, citations: number) => {
    view.dispatch(view.state.tr.setMeta(supernumbersPluginKey, {type: 'setData', data: {block: {comments, citations}}}))
  }
  try {
    setCounts(1, 0)
    expect(view.dom.querySelector('button')?.textContent).toBe('1')
    setCounts(2, 1)
    expect(view.dom.querySelector('button')?.textContent).toBe('3')
    expect(view.dom.querySelector('button')?.title).toBe('References: 2 comments and 1 document reference')
    // The total stays the same, but the tooltip must reflect the new source types.
    setCounts(1, 2)
    expect(view.dom.querySelector('button')?.title).toBe('References: 1 comment and 2 document references')
    setCounts(0, 0)
    expect(view.dom.querySelector('button')).toBeNull()
  } finally {
    view.destroy()
  }
})
