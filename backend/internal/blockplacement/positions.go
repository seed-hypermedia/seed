package blockplacement

// Trash is the parent of deleted blocks.
const Trash = "◊"

// Position is the winning move for a block after replay.
type Position struct {
	Parent   string
	Position OpID
}

// Positions holds the result of replaying moves in operation ID order.
type Positions map[string]Position

// Apply rejects cyclic moves without disturbing the previous position.
func (p Positions) Apply(id OpID, block, parent string) (prev Position, replaced, accepted bool) {
	if block == parent || p.IsAncestor(block, parent) {
		return Position{}, false, false
	}

	prev, replaced = p[block]
	p[block] = Position{Parent: parent, Position: id}
	return prev, replaced, true
}

// IsAncestor reports whether ancestor is on child's parent chain. The bound
// also makes corrupt historical graphs safe to inspect.
func (p Positions) IsAncestor(ancestor, child string) bool {
	for steps := len(p); steps >= 0; steps-- {
		n, ok := p[child]
		if !ok || n.Parent == "" || n.Parent == Trash {
			return false
		}

		if n.Parent == ancestor {
			return true
		}

		child = n.Parent
	}

	return false
}

// Visible reports whether a block can be reached from the document root.
func (p Positions) Visible(block string) bool {
	for steps := len(p); steps >= 0; steps-- {
		if block == "" || block == Trash {
			return false
		}

		n, ok := p[block]
		if !ok {
			return false
		}

		if n.Parent == "" {
			return true
		}

		block = n.Parent
	}

	return false
}
