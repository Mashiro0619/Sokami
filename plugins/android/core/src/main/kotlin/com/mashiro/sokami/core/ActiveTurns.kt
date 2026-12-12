package com.mashiro.sokami.core

import kotlinx.collections.immutable.PersistentList
import kotlinx.collections.immutable.toPersistentList

/** A stable immutable history prefix and a separately replaceable active tail. */
class ActiveTurns internal constructor(
    internal val prefix: PersistentList<TurnEntry>,
    val tail: TurnEntry,
) : AbstractList<TurnEntry>(), RandomAccess {
    val history: List<TurnEntry> get() = prefix
    override val size: Int get() = prefix.size + 1
    override fun get(index: Int) = if (index == prefix.size) tail else prefix[index]

    override fun equals(other: Any?): Boolean = when {
        this === other -> true
        other is ActiveTurns && prefix === other.prefix -> tail == other.tail
        else -> super.equals(other)
    }

    override fun hashCode(): Int = super.hashCode()
}

internal fun List<TurnEntry>.appendTurn(turn: TurnEntry): List<TurnEntry> {
    val history = if (this is ActiveTurns) prefix.adding(tail) else toPersistentList()
    return ActiveTurns(history, turn)
}

internal fun List<TurnEntry>.replaceTurn(index: Int, entry: TurnEntry): List<TurnEntry> {
    val base = if (this is ActiveTurns) prefix else subList(0, lastIndex).toPersistentList()
    return if (index == lastIndex) ActiveTurns(base, entry)
    else ActiveTurns(base.replacingAt(index, entry), last())
}
