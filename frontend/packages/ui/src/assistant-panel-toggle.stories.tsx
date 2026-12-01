import type {Meta, StoryObj} from '@storybook/react'
import {useState} from 'react'
import {AssistantPanelHeaderButton, AssistantPanelMenuItem, AssistantPanelToggleContext} from './assistant-panel-toggle'

type ToggleArgs = {initiallyOpen: boolean}

function HostedToggle({initiallyOpen, menu}: ToggleArgs & {menu?: boolean}) {
  const [isOpen, setOpen] = useState(initiallyOpen)
  return (
    <AssistantPanelToggleContext.Provider value={{isOpen, toggle: () => setOpen(!isOpen)}}>
      {menu ? <AssistantPanelMenuItem /> : <AssistantPanelHeaderButton />}
    </AssistantPanelToggleContext.Provider>
  )
}

const meta = {
  title: 'Components/AssistantPanelToggle',
  component: HostedToggle,
  tags: ['autodocs'],
  args: {initiallyOpen: false},
} satisfies Meta<typeof HostedToggle>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const Open: Story = {args: {initiallyOpen: true}}
export const MenuItem: Story = {args: {menu: true}}
export const NoHost: Story = {render: () => <AssistantPanelHeaderButton />}
