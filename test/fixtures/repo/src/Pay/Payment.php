<?php

namespace App\Pay;

class Payment
{
    public function confirm(string $outTradeNo, int $cents): bool
    {
        // fixture placeholder for **/*Payment.php path instructions
        return $cents > 0;
    }
}
